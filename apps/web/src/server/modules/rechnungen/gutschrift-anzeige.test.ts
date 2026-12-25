import { buildEInvoice, parseEInvoiceXml } from "@haben/dokumente";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sampleDocument } from "../../../../../../packages/dokumente/src/samples.ts";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";
import { kuerzeKorrektur } from "./test-korrektur.ts";

/*
 * Eine übernommene Gutschrift, die der Kunde im Gutschriftverfahren ausgestellt hat (§ 14 Abs. 2 Satz 5 UStG), heißt
 * überall „Gutschrift“ (#3744). Beispiel aus dem Issue: GS-2026-12 über 119,00 €. Daneben dieselben Beträge als Rechnung
 * SHOP-1042: Sie heißt wie bisher, und beide buchen gleich.
 */
describe.skipIf(!testDatabaseUrl)("Übernommene Gutschrift heißt Gutschrift (Postgres, #3744)", () => {
  let rechnungen: typeof import("./index.ts");
  let suche: typeof import("./search.ts");
  let mail: typeof import("./invoice-mail.ts");
  let mahnung: typeof import("./dunning.ts");
  let kopieren: typeof import("./rechnung-kopieren.ts");
  let contacts: typeof import("../stammdaten/contacts.ts");
  let archiv: typeof import("../archiv/index.ts");
  let sql: postgres.Sql;
  const actor = "test:gutschrift";
  const HEUTE = "2026-11-20";
  const artikel = (description: string) => ({ description, quantity: 1000, unit: "Psch." as const, unitPrice: 5_000, taxRate: 1900 as const });
  const zeilen = [artikel("Provision Entwurf A"), artikel("Provision Entwurf B")];
  const datei = (bytes: Uint8Array) => ({ bytes, filename: "original.pdf", mimeType: "application/pdf" });
  const NUMMERN = { gutschrift: "GS-2026-12", rechnung: "SHOP-1042" } as const;
  type Art = keyof typeof NUMMERN;
  const pdfs = {} as Record<Art | "storno" | "korrektur", Uint8Array>;
  let contactId: string;

  beforeAll(async () => {
    sql = await setupTestDb();
    rechnungen = await import("./index.ts");
    suche = await import("./search.ts");
    mail = await import("./invoice-mail.ts");
    mahnung = await import("./dunning.ts");
    kopieren = await import("./rechnung-kopieren.ts");
    contacts = await import("../stammdaten/contacts.ts");
    archiv = await import("../archiv/index.ts");
    const termine = { issueDate: "2026-10-02", dueDate: "2026-10-16" };
    for (const art of ["gutschrift", "rechnung"] as const)
      pdfs[art] = (await buildEInvoice({ ...sampleDocument({ number: NUMMERN[art], lines: zeilen }), ...termine })).pdf;
    const corrects = { number: NUMMERN.gutschrift, issueDate: termine.issueDate };
    const minderung = async (kind: "storno" | "korrektur", number: string, lines: typeof zeilen) =>
      (await buildEInvoice({ ...sampleDocument({ kind, number, lines }), issueDate: "2026-10-20", dueDate: "2026-10-20", corrects })).pdf;
    pdfs.storno = await minderung("storno", "SHOP-S-1", zeilen);
    pdfs.korrektur = await minderung("korrektur", "SHOP-G-1", [zeilen[1]!]);
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate seals, audit_log, mail_log, mail_settings, dunnings, company, year_closings, invoice_settlements, invoices,
      invoice_number_counters, contacts, journal_entries, write_offs, allocations, cash_entries cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, kontenrahmen, versteuerung)
      values (1, 'Erika Mustermann', 'Lindenstraße 12', '10969', 'Berlin', 'rechnung@mustermann.example', '+49 30 1234567', '13/345/67890',
              'DE123456789', 'BE', 'DE89370400440532013000', 'SKR03', 'soll')`;
    const kunde = { kundennummer: "", name: "Printshop Nord GmbH", strasse: "Hafenweg 3", plz: "20457", ort: "Hamburg", land: "DE", email: "k@example.com" };
    contactId = (await contacts.createContact(actor, { ...kunde, ustId: "", iban: "", leitwegId: "", defaultFormat: null })).id;
  });

  async function uebernehmen(art: Art, over: Record<string, unknown> = {}) {
    const vorschlag = await rechnungen.foreignInvoiceProposal(datei(pdfs[art]));
    return (await rechnungen.adoptForeignInvoiceFile(actor, { ...vorschlag, contactId, art, ...over }, datei(pdfs[art]), kleinunternehmerStand)).id;
  }
  const belegart = async (id: string) => (await sql`select kind, document_type from invoices where id = ${id}`)[0];
  const probleme = () => sql`select * from haben_integrity_problems(100)`;

  it("speichert die Belegart am festgeschriebenen Beleg; eine Rechnung hat keine, und beide buchen gleich", async () => {
    const gutschrift = await uebernehmen("gutschrift");
    const rechnung = await uebernehmen("rechnung");
    expect(await belegart(gutschrift)).toEqual({ kind: "rechnung", document_type: "gutschrift" });
    expect(await belegart(rechnung)).toEqual({ kind: "rechnung", document_type: null });
    const buchung = (id: string) => sql`select l.account, l.debit, l.credit from journal_lines l join journal_entries e on e.id = l.entry_id
      where e.source_id = ${id} order by l.account, l.debit`;
    // Leistung im September, Beleg vom 02.10.: Die Steuer zählt im Leistungsmonat und läuft deshalb über 1766
    expect(await buchung(gutschrift)).toEqual([
      { account: "1400", debit: 11900, credit: 0 },
      { account: "1766", debit: 0, credit: 1900 },
      { account: "1766", debit: 1900, credit: 0 },
      { account: "1776", debit: 0, credit: 1900 },
      { account: "8400", debit: 0, credit: 10000 },
    ]);
    expect(await buchung(gutschrift)).toEqual(await buchung(rechnung));
    expect(await probleme()).toEqual([]);
  });

  it("versiegelt die Belegart mit: Eine stille Änderung fällt auf", async () => {
    const id = await uebernehmen("gutschrift");
    await expect(sql`update invoices set document_type = null where id = ${id}`).rejects.toThrow();
    const rollback = new Error("rollback");
    const befunde: postgres.Row[] = [];
    await sql
      .begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update invoices set document_type = null where id = ${id}`;
        await tx`set local session_replication_role = origin`;
        befunde.push(...(await tx`select tabelle, zeile from haben_integrity_problems(100)`));
        throw rollback;
      })
      .catch((error) => {
        if (error !== rollback) throw error;
      });
    expect(befunde).toContainEqual({ tabelle: "invoices", zeile: id });
  });

  it("gibt die Belegart nur einer Rechnung, nie Storno oder Korrektur", async () => {
    const original = await uebernehmen("gutschrift");
    await expect(sql`insert into invoices (kind, document_type, corrects_id, contact_id, issue_date, due_date)
      values ('storno', 'gutschrift', ${original}, ${contactId}, '2026-10-02', '2026-10-02')`).rejects.toThrow(/invoices_document_type/);
  });

  it("nennt sie in Rechnungsliste, Schnellsuche und Kontaktverlauf", async () => {
    await uebernehmen("gutschrift");
    await uebernehmen("rechnung");
    const arten = (zeilen: { number: string | null; documentType: string | null }[]) => Object.fromEntries(zeilen.map((z) => [z.number, z.documentType]));
    const erwartet = { [NUMMERN.gutschrift]: "gutschrift", [NUMMERN.rechnung]: null };
    expect(arten(await rechnungen.listInvoices(HEUTE))).toEqual(erwartet);
    const { invoices } = await suche.searchRechnungen("Printshop", ["invoices"], { includeDrafts: true });
    expect(arten(invoices!.hits)).toEqual(erwartet);
    const { sales } = await archiv.contactHistory(contactId, HEUTE);
    expect(arten(sales.rows as never)).toEqual(erwartet);
  });

  it("nennt sie in der E-Mail, auch im Namen des Anhangs", async () => {
    const entwurf = await mail.invoiceMailDraft(await uebernehmen("gutschrift"));
    expect(entwurf.subject).toContain("Gutschrift GS-2026-12");
    expect(entwurf.body).toContain("Gutschrift");
    expect(`${entwurf.subject} ${entwurf.body}`).not.toMatch(/Rechnung/);
    expect(entwurf.attachments).toEqual(["Gutschrift-GS-2026-12-Erika-Mustermann.pdf"]);
    expect((await mail.invoiceMailDraft(await uebernehmen("rechnung"))).subject).toContain("Rechnung SHOP-1042");
  });

  it("nennt sie in der Mahnung und in deren E-Mail", async () => {
    const mahnen = async (art: Art) => {
      const invoiceId = await uebernehmen(art);
      const entwurf = (await mahnung.dunningDraft(invoiceId, HEUTE))!;
      const { intro, closing } = entwurf.texts[1];
      const eingabe = { invoiceId, level: 1 as const, dueDate: "2026-12-04", fee: 0, flatFee: false, interest: null, intro, closing };
      const gemahnt = await mahnung.createDunning(actor, eingabe, HEUTE);
      return { entwurf, intro, mail: await mail.dunningMailDraft(gemahnt.id) };
    };
    const gutschrift = await mahnen("gutschrift");
    expect(gutschrift.entwurf.invoice.documentType).toBe("gutschrift");
    expect(gutschrift.intro).toContain("Für die folgende Gutschrift");
    expect(gutschrift.mail.subject).toBe("Zahlungserinnerung zur Gutschrift GS-2026-12");
    expect(gutschrift.mail.body).toContain("zur Gutschrift GS-2026-12 vom 02.10.2026");
    const rechnung = await mahnen("rechnung");
    expect(rechnung.intro).toContain("Für die folgende Rechnung");
    expect(rechnung.mail.subject).toBe("Zahlungserinnerung zur Rechnung SHOP-1042");
  });

  it("Storno in Haben: „zur Gutschrift“ im Beleg, der eigene Titel bleibt", async () => {
    const id = await uebernehmen("gutschrift");
    const storno = await rechnungen.cancelInvoice(actor, id, "2026-10-20");
    expect(await belegart(storno.id)).toEqual({ kind: "storno", document_type: null });
    expect(parseEInvoiceXml(storno.xml!).paymentTerms).toBe("Die ursprüngliche Gutschrift wird storniert.");
    expect((await rechnungen.getInvoice(storno.id))!.corrects).toMatchObject({ number: "GS-2026-12", documentType: "gutschrift" });
    const zuRechnung = await rechnungen.cancelInvoice(actor, await uebernehmen("rechnung"), "2026-10-20");
    expect(parseEInvoiceXml(zuRechnung.xml!).paymentTerms).toBe("Die ursprüngliche Rechnung wird storniert.");
    expect(await probleme()).toEqual([]);
  });

  it("Korrektur in Haben: ebenso", async () => {
    const entwurf = await rechnungen.createCorrection(actor, await uebernehmen("gutschrift"), "2026-10-20");
    expect(await belegart(entwurf.id)).toEqual({ kind: "korrektur", document_type: null });
    await kuerzeKorrektur(rechnungen, actor, entwurf.id);
    const korrektur = await rechnungen.finalizeInvoice(actor, entwurf.id, kleinunternehmerStand);
    expect(parseEInvoiceXml(korrektur.xml!).paymentTerms).toBe("Die ursprüngliche Gutschrift wird um den ausgewiesenen Betrag korrigiert.");
  });

  it("Storno und Korrektur aus dem Fremdsystem: Vorschlag, Meldungen und Notiz sprechen von der Gutschrift", async () => {
    const invoiceId = await uebernehmen("gutschrift");
    const { korrigiert } = await rechnungen.foreignInvoiceProposal(datei(pdfs.korrektur));
    expect(korrigiert).toMatchObject({ number: "GS-2026-12", documentType: "gutschrift" });
    const zuFrueh = { invoiceId, issueDate: "2026-10-01" };
    await expect(rechnungen.adoptForeignCorrectionFile(actor, { ...zuFrueh, number: "SHOP-G-1" }, datei(pdfs.korrektur))).rejects.toThrow(
      "Die Korrektur ist älter als die Gutschrift GS-2026-12.",
    );
    await expect(rechnungen.adoptForeignCancellationFile(actor, { ...zuFrueh, number: "SHOP-S-1" }, datei(pdfs.storno))).rejects.toThrow(
      "Das Storno ist älter als die Gutschrift GS-2026-12.",
    );
    const { cancels } = await rechnungen.foreignInvoiceProposal(datei(pdfs.storno));
    expect(cancels).toMatchObject({ number: "GS-2026-12", documentType: "gutschrift" });
    const { id } = await rechnungen.adoptForeignCancellationFile(actor, { invoiceId, number: "SHOP-S-1", issueDate: "2026-10-20" }, datei(pdfs.storno));
    const [storno] = await sql`select note, document_type from invoices where id = ${id}`;
    expect(storno).toEqual({ note: "Storno der Gutschrift GS-2026-12 aus dem Fremdsystem übernommen; das PDF ist das Original.", document_type: null });
  });

  it("Korrektur aus dem Fremdsystem: Die Notiz nennt die Gutschrift", async () => {
    const invoiceId = await uebernehmen("gutschrift");
    const angaben = { invoiceId, number: "SHOP-G-1", issueDate: "2026-10-20" };
    const { id } = await rechnungen.adoptForeignCorrectionFile(actor, angaben, datei(pdfs.korrektur));
    expect((await sql`select note from invoices where id = ${id}`)[0]!.note).toContain("Korrektur der Gutschrift GS-2026-12");
  });

  it("Meldungen beim Übernehmen nennen die Gutschrift, bei einer Rechnung bleiben sie", async () => {
    const faellig = { dueDate: "2026-09-01" };
    await expect(uebernehmen("gutschrift", faellig)).rejects.toThrow("Das Fälligkeitsdatum liegt vor dem Gutschriftdatum.");
    await expect(uebernehmen("rechnung", faellig)).rejects.toThrow("Das Fälligkeitsdatum liegt vor dem Rechnungsdatum.");
    await sql`update company set rechtsform = 'gmbh', sphaeren = true`;
    await expect(uebernehmen("gutschrift")).rejects.toThrow("Gutschrift ohne Sphäre");
    await expect(uebernehmen("rechnung")).rejects.toThrow("Rechnung ohne Sphäre");
    await sql`update company set sphaeren = false`;
    await uebernehmen("gutschrift");
    await uebernehmen("rechnung");
    await expect(uebernehmen("gutschrift")).rejects.toThrow("Die Nummer der Gutschrift GS-2026-12 gibt es in Haben schon.");
    await expect(uebernehmen("rechnung")).rejects.toThrow("Die Rechnungsnummer SHOP-1042 gibt es in Haben schon.");
  });

  it("nennt sie in den Hinweisen zu Voranmeldung und Versteuerung", async () => {
    await sql`insert into vat_returns (year, month, status, kz81, kz86, kz66, kz83, sent_at) values (2026, 9, 'sent', 0, 0, 0, 0, '2026-10-10T08:00:00Z')`;
    const hinweis = async (art: Art) => rechnungen.leistungsmonatHinweisFuer((await rechnungen.getInvoice(await uebernehmen(art)))!.invoice);
    expect(await hinweis("rechnung")).toMatch(/^Diese Rechnung mit Meldetag 30\.09\.2026 gehört in die Voranmeldung 09\/2026/);
    const stelleUm = (versteuerung: string) =>
      sql.begin(async (tx) => {
        // Sonst sperrt Haben den Wechsel im laufenden Jahr
        await tx`set local session_replication_role = replica`;
        await tx`update company set versteuerung = ${versteuerung}`;
      });
    await stelleUm("ist");
    await expect(uebernehmen("gutschrift")).rejects.toThrow("bitte ein Gutschriftdatum im laufenden Jahr wählen");
    await stelleUm("soll");
    expect(await hinweis("gutschrift")).toMatch(/^Diese Gutschrift mit Meldetag 30\.09\.2026 gehört in die Voranmeldung 09\/2026/);
  });

  it("nennt sie in den Meldungen beim Verrechnen mit ihrer Korrektur", async () => {
    const invoiceId = await uebernehmen("gutschrift");
    const [konto] = await sql`insert into bank_accounts (name, iban, purpose) values ('Geschäftskonto', 'DE89370400440532013000', 'geschaeft') returning id`;
    const [auszug] = await sql`insert into bank_imports (bank_account_id, filename, sha256, format, added, skipped)
      values (${konto!.id}, 'umsatz.csv', ${"a".repeat(64)}, 'swan', 1, 0) returning id`;
    const [umsatz] = await sql`insert into bank_transactions (bank_account_id, import_id, booking_date, amount, counterparty_name, dedup_hash)
      values (${konto!.id}, ${auszug!.id}, '2026-10-16', 11900, 'Printshop Nord GmbH', 'gs') returning id`;
    const bank = await import("../bank/index.ts");
    await bank.allocate(actor, { kind: "invoice", transactionId: umsatz!.id, invoiceId, amount: 11_900 });
    const { id: counterInvoiceId } = await rechnungen.createCorrection(actor, invoiceId, "2026-10-20");
    await rechnungen.finalizeInvoice(actor, counterInvoiceId, kleinunternehmerStand);
    const { settleInvoices } = await import("./verrechnung.ts");
    const verrechnen = () => settleInvoices(actor, { invoiceId, counterInvoiceId, amount: 100, date: "2026-10-20", note: "SHOP-G-1" });
    await expect(verrechnen()).rejects.toThrow("Die Gutschrift ist bereits ausgeglichen.");
    const [zuordnung] = await sql`select id from allocations where invoice_id = ${invoiceId}`;
    await bank.reverseAllocation(actor, zuordnung!.id);
    await expect(verrechnen()).rejects.toThrow("Eine Korrektur über den vollen, noch unbezahlten Gutschriftbetrag ist ein Storno; storniere die Gutschrift");
  });

  it("nennt sie in den Meldungen der Mahnung über die REST-API", async () => {
    const id = await uebernehmen("gutschrift");
    const { saveMailSettings } = await import("../mail/index.ts");
    const zugang = { host: "smtp.example.com", port: 465, secure: true, username: "test", password: "testpasswort", fromAddress: "r@example.com" };
    await saveMailSettings(actor, { ...zugang, reminderTo: "i@example.com", remindersEnabled: false, reminderDays: [] });
    const mahne = async (level: 1 | 2, senden: boolean, eingang = false) => {
      const eingabe = { source: "fremdsystem", today: HEUTE, level, senden, flatFee: false, interest: null, eingangOffen: async () => eingang };
      const ergebnis = await rechnungen.dunExternalInvoice(actor, id, eingabe);
      return ergebnis.ok ? null : ergebnis.message;
    };
    expect(await mahne(1, false, true)).toContain("der zu dieser Gutschrift passt (Nummer der Gutschrift oder offener Betrag)");
    expect(await mahne(1, false)).toBeNull();
    expect((await sql`select intro from dunnings where invoice_id = ${id}`)[0]!.intro).toContain("Für die folgende Gutschrift");
    expect(await mahne(2, false)).toBeNull();
    expect(await mahne(1, true)).toMatch(/^Zu dieser Gutschrift gibt es schon die /);
    await sql`insert into write_offs (kind, invoice_id, date, amount) values ('forderungsausfall', ${id}, '2026-11-01', 11900)`;
    expect(await mahne(2, true)).toMatch(/^Für diese Gutschrift ist nichts offen\./);
  });

  it("nennt sie, wenn die Beträge einer Korrektur aus dem Fremdsystem nicht zum Gesamtstand passen", async () => {
    await uebernehmen("gutschrift");
    const { readForeignFile } = await import("./fremdrechnung.ts");
    const { correctionProposal } = await import("./fremdkorrektur-uebernommen.ts");
    const { invoice } = (await readForeignFile(datei(pdfs.korrektur))) as Exclude<Awaited<ReturnType<typeof readForeignFile>>, null | "unlesbar">;
    const steuer = invoice.taxes[0]!.tax - 1;
    const falsch = { ...invoice, taxes: [{ ...invoice.taxes[0]!, tax: steuer }], gross: invoice.gross - 1 };
    expect(JSON.stringify(await correctionProposal(falsch))).toContain("die Steuer passt nicht zum Gesamtstand der Gutschrift: zu 19 %");
  });

  it("eine Kopie ist wieder eine eigene Rechnung", async () => {
    const kopie = await kopieren.copyInvoice(actor, await uebernehmen("gutschrift"), HEUTE);
    expect(await belegart(kopie.id)).toEqual({ kind: "rechnung", document_type: null });
  });

  it("schon übernommene Gutschriften bleiben, wie sie sind: Ohne Belegart heißen sie weiter Rechnung", async () => {
    // Vor #3744 übernommen: Belegart nur in der Notiz
    const id = await uebernehmen("rechnung");
    expect((await mail.invoiceMailDraft(id)).subject).toContain("Rechnung SHOP-1042");
    expect((await rechnungen.listInvoices(HEUTE, id))[0]!.documentType).toBeNull();
  });
});

import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";
import type { BelegEingaben } from "./beleg-umsaetze.ts";

/* Bankumsätze am ungebuchten Beleg (#3876), das Beispiel aus dem Issue. Daten erfunden. */
describe.skipIf(!testDatabaseUrl)("Bankumsätze am ungebuchten Beleg (Postgres, #3876)", () => {
  let bank: typeof import("./index.ts");
  let documents: typeof import("../belege/index.ts");
  let invoices: typeof import("../rechnungen/index.ts");
  let kleinunternehmerStand: typeof import("../auswertungen/index.ts").kleinunternehmerStand;
  let sql: postgres.Sql;
  let giro: string;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("./index.ts");
    documents = await import("../belege/index.ts");
    invoices = await import("../rechnungen/index.ts");
    ({ kleinunternehmerStand } = await import("../auswertungen/index.ts"));
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate document_settlements, document_cancellations, write_offs, allocations, bank_transactions, bank_imports,
      bank_accounts, journal_lines, journal_entries, document_amounts, documents, contacts, vat_returns, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, iban, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY',
              'DE89370400440532013000', 'ist', 'SKR03')`;
    giro = await konto("Girokonto", "DE02120300000000202051");
  });

  async function konto(name: string, iban: string | null, purpose = "geschaeft", provider: string | null = null) {
    const [row] = await sql`insert into bank_accounts (name, iban, purpose, provider) values (${name}, ${iban}, ${purpose}, ${provider}) returning id`;
    return String(row!.id);
  }

  type Umsatz = { am?: string; betrag?: number; name?: string; zweck?: string; iban?: string | null; auf?: string; referenz?: string };
  async function umsatz({ am = "2026-12-05", betrag = -8560, name = "Kartenzahlung Marktplatz", zweck = "", iban = null, auf = giro, referenz }: Umsatz = {}) {
    const schluessel = crypto.randomUUID();
    const [quelle] = await sql`insert into bank_imports (bank_account_id, filename, sha256, format, added, skipped)
      values (${auf}, 'a.csv', ${schluessel.replaceAll("-", "").repeat(2)}, 'swan', 1, 0) returning id`;
    const [row] =
      await sql`insert into bank_transactions (bank_account_id, import_id, booking_date, amount, counterparty_name, counterparty_iban, purpose, dedup_hash, end_to_end_id)
      values (${auf}, ${quelle!.id}, ${am}, ${betrag}, ${name}, ${iban}, ${zweck}, ${schluessel}, ${referenz ?? null}) returning id`;
    return String(row!.id);
  }

  /** Beleg über 85,60 €, auf Wunsch gebucht */
  async function beleg({ nummer = "F-2001", datum = "2026-12-03", buchen = false } = {}) {
    const bytes = new TextEncoder().encode(`\u00ff${nummer}`);
    bytes.set([0xff, 0xd8, 0xff]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `${nummer}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Fachbuch Musterstadt",
        supplierUstId: "",
        invoiceNumber: nummer,
        documentDate: datum,
        dueDate: null,
        category: "literatur",
        payment: "bank",
        note: "",
        amounts: [{ taxRate: 700, net: 8000, tax: 560 }],
      }),
    );
    if (buchen) await documents.bookDocument(actor, id);
    return id;
  }

  /** Gebuchter Beleg F-1999 über 856,00 € */
  async function grosserBeleg() {
    const id = await beleg({ nummer: "F-1999", datum: "2026-10-01" });
    await sql`update document_amounts set net = 80000, tax = 5600 where document_id = ${id}`;
    await sql`update document_splits set net = 80000, tax = 5600 where document_id = ${id}`;
    await sql`update documents set net = 80000, tax = 5600, gross = 85600 where id = ${id}`;
    await documents.bookDocument(actor, id);
  }

  const frage = async (id: string, rest: Partial<BelegEingaben> = {}) =>
    bank.umsaetzeZumBeleg({
      id,
      supplierName: "Fachbuch Musterstadt",
      supplierContactId: null,
      invoiceNumber: "F-2001",
      documentDate: "2026-12-03",
      dueDate: null,
      gross: 8560,
      payment: "bank",
      ...rest,
    });
  const gefunden = async (id: string, rest: Partial<BelegEingaben> = {}) => (await frage(id, rest)).treffer.map((t) => t.umsatz.id);

  /** Was der Bankabgleich zum selben Umsatz vorschlägt */
  const abgleich = async (id: string) => {
    const detail = (await bank.transactionDetail(id))!;
    return { direkt: detail.direct?.kind ?? null, posten: detail.suggestions.map((s) => s.item.type + ":" + s.item.number) };
  };

  it("zeigt im Beispiel den Umsatz mit Konto und fragt nach dem Jahr", async () => {
    const id = await beleg();
    const zahlung = await umsatz();
    expect(await frage(id, { documentDate: "2023-12-03" })).toEqual({
      belegdatum: "2026-12-03",
      treffer: [
        {
          umsatz: {
            id: zahlung,
            bookingDate: "2026-12-05",
            amount: -8560,
            counterpartyName: "Kartenzahlung Marktplatz",
            kontoId: giro,
            konto: "Girokonto",
            privat: false,
          },
          gruende: ["Betrag stimmt exakt"],
          nurBetrag: true,
          tage: 1098,
        },
      ],
    });
  });

  it("kennzeichnet den Umsatz eines privaten Kontos: Dort fehlt „Buchen und zuordnen“ in der GbR", async () => {
    const id = await beleg();
    await umsatz({ auf: await konto("Privatkonto", "DE44500105175407324931", "privat") });
    expect((await frage(id)).treffer.map((t) => [t.umsatz.konto, t.umsatz.privat])).toEqual([["Privatkonto", true]]);
  });

  it("folgt den Eingaben, nicht dem gespeicherten Beleg: Betrag, Kontakt und Bezahlung", async () => {
    const id = await beleg();
    const [kontakt] = await sql`insert into contacts (name, iban) values ('Fachbuch Musterstadt', 'DE12500105170648489890') returning id`;
    const andere = await umsatz({ betrag: -4000, iban: "DE12500105170648489890" });
    expect(await gefunden(id)).toEqual([]);
    expect(await gefunden(id, { gross: 4000 })).toEqual([andere]);
    expect(await gefunden(id, { gross: 4000, payment: "privat" })).toEqual([]);
    expect(await gefunden(id, { gross: 4000, payment: "privat", supplierContactId: String(kontakt!.id) })).toEqual([andere]);
  });

  it("zeigt an einer Gutschrift den Eingang", async () => {
    const id = await beleg();
    await umsatz();
    const eingang = await umsatz({ betrag: 8560 });
    expect(await gefunden(id, { gross: -8560 })).toEqual([eingang]);
  });

  it("lässt weg, was der Bankabgleich einem gebuchten Beleg vorschlägt", async () => {
    const id = await beleg();
    await beleg({ nummer: "F-1999", buchen: true });
    await umsatz({ zweck: "Rechnung F-1999" });
    const frei = await umsatz({ am: "2026-12-06" });
    expect(await gefunden(id)).toEqual([frei]);
  });

  it("überlässt den Umsatz bei Gleichstand dem gebuchten Beleg", async () => {
    const id = await beleg();
    await beleg({ nummer: "F-1999", buchen: true });
    await umsatz({ name: "Fachbuch Musterstadt" });
    expect(await gefunden(id)).toEqual([]);
  });

  it("lässt zugeordnete Umsätze und Geldtransit weg", async () => {
    const id = await beleg();
    const gebucht = await beleg({ nummer: "F-1999", buchen: true });
    const zugeordnet = await umsatz();
    await bank.allocate(actor, { kind: "document", transactionId: zugeordnet, documentId: gebucht, amount: -8560 });
    const tagesgeld = "DE44500105175407324931";
    await konto("Tagesgeld", tagesgeld);
    await umsatz({ name: "Testfirma", iban: tagesgeld });
    expect(await gefunden(id)).toEqual([]);
  });

  it("lässt einen teilweise zugeordneten Umsatz weg, auch wenn sein Rest genau passt", async () => {
    const id = await beleg();
    const gebucht = await beleg({ nummer: "F-1999", buchen: true });
    const teilweise = await umsatz({ betrag: -17120 });
    await bank.allocate(actor, { kind: "document", transactionId: teilweise, documentId: gebucht, amount: -8560 });
    expect(await gefunden(id)).toEqual([]);
  });

  it("lässt eine mögliche und eine bestätigte Dublette weg", async () => {
    const id = await beleg();
    const original = await umsatz();
    const doppelt = await umsatz();
    const [verdacht] = await sql`insert into bank_duplicate_reviews (transaction_id, original_transaction_id) values (${doppelt}, ${original}) returning id`;
    expect(await gefunden(id)).toEqual([original]);
    await bank.decideDuplicate(actor, { id: String(verdacht!.id), decision: "duplicate", requestId: crypto.randomUUID() });
    expect(await gefunden(id)).toEqual([original]);
  });

  it("zeigt den Einkauf mit PayPal, solange es keine Gegenbuchung gibt, wie der Bankabgleich", async () => {
    const id = await beleg();
    const paypal = await konto("PayPal", null, "zahlungsdienstleister", "paypal");
    const einkauf = await umsatz({ name: "PayPal Europe S.a.r.l. et Cie S.C.A" });
    expect(await gefunden(id)).toEqual([einkauf]);
    await umsatz({ betrag: 8560, name: "Bankgutschrift", auf: paypal });
    expect(await gefunden(id)).toEqual([]);
  });

  it("lässt Geldtransit über die gemeinsame Referenz weg (#1949)", async () => {
    const id = await beleg();
    const paypal = await konto("PayPal", null, "zahlungsdienstleister", "paypal");
    const referenz = "1049876543210";
    await umsatz({ name: "PayPal Europe S.a.r.l. et Cie S.C.A", referenz });
    await umsatz({ betrag: 8560, name: "Bankgutschrift", auf: paypal, referenz });
    expect(await gefunden(id, { gross: -8560 })).toEqual([]);
  });

  it("nimmt für die Steuerberatung nur den gespeicherten Beleg", async () => {
    const id = await beleg({ datum: "2023-12-03" });
    const zahlung = await umsatz();
    expect(await bank.umsaetzeZumGespeichertenBeleg(id)).toMatchObject({ belegdatum: "2026-12-03", treffer: [{ umsatz: { id: zahlung } }] });
    // Umsätze auf privaten Konten gehen sie nichts an, auch wenn „vom Geschäftskonto bezahlt“ dasteht
    const privat = await umsatz({ name: "Fachbuch Musterstadt", auf: await konto("Privatkonto", "DE44500105175407324931", "privat") });
    expect(await gefunden(id)).toContain(privat);
    expect((await bank.umsaetzeZumGespeichertenBeleg(id)).treffer.map((t) => t.umsatz.id)).toEqual([zahlung]);
    await sql`update documents set currency = 'USD', exchange_rate = '1.1' where id = ${id}`;
    expect((await bank.umsaetzeZumGespeichertenBeleg(id)).treffer).toEqual([]);
    expect((await bank.umsaetzeZumGespeichertenBeleg(crypto.randomUUID())).treffer).toEqual([]);
  });

  it("zeigt bei privat bezahlten Belegen keinen Umsatz des privaten Kontos", async () => {
    const id = await beleg();
    const privat = await konto("Privatkonto", "DE44500105175407324931", "privat");
    await umsatz({ name: "Fachbuch Musterstadt", auf: privat });
    expect(await gefunden(id, { payment: "privat" })).toEqual([]);
  });

  it("zeigt am gebuchten Beleg und ohne Betrag nichts", async () => {
    await umsatz();
    expect(await gefunden(await beleg({ nummer: "F-2002" }), { gross: 0 })).toEqual([]);
    expect(await gefunden(await beleg({ buchen: true }))).toEqual([]);
  });

  it("zeigt den Umsatz, der genau diesen Beleg nennt, auch wenn er als Teilbetrag zu einem gebuchten passt", async () => {
    const [kontakt] = await sql`insert into contacts (name, iban) values ('Fachbuch Musterstadt', 'DE12500105170648489890') returning id`;
    const id = await beleg();
    const gross = await beleg({ nummer: "F-1999" });
    await sql`update documents set supplier_contact_id = ${kontakt!.id} where id = ${gross}`;
    await sql`update document_amounts set net = 80000, tax = 5600 where document_id = ${gross}`;
    await sql`update documents set net = 80000, tax = 5600, gross = 85600 where id = ${gross}`;
    await sql`update document_splits set net = 80000, tax = 5600 where document_id = ${gross}`;
    await documents.bookDocument(actor, gross);
    const zahlung = await umsatz({ name: "Fachbuch Musterstadt", iban: "DE12500105170648489890", zweck: "Rechnung F-2001" });
    expect((await abgleich(zahlung)).posten).toEqual(["document:F-1999"]);
    expect(await gefunden(id, { supplierContactId: String(kontakt!.id) })).toEqual([zahlung]);
  });

  it.each([
    ["fehlt, auch wenn nur dort die Nummer passt", "Kartenzahlung Marktplatz", "2026-12-20", "Rate 2 zu Rechnung F-1999", false],
    ["fehlt, auch wenn hier Name und Datum passen", "Fachbuch Musterstadt", "2026-12-05", "Rate 2 zu Rechnung F-1999", false],
    ["bleibt, wenn sie auch diesen Beleg nennt", "Fachbuch Musterstadt", "2026-12-05", "Rechnung F-2001, offen noch F-1999", true],
  ])("eine Zahlung, die einen gebuchten Beleg über mehr nennt, %s", async (_fall, name, am, zweck, bleibt) => {
    const id = await beleg();
    await grosserBeleg();
    const u = await umsatz({ name, am, zweck });
    expect((await abgleich(u)).posten).toEqual(["document:F-1999"]);
    expect(await gefunden(id)).toEqual(bleibt ? [u] : []);
  });

  it("lässt die Rate auch weg, wenn davor ein gleich hoher gebuchter Beleg steht", async () => {
    const id = await beleg();
    await grosserBeleg();
    await beleg({ nummer: "F-1998", datum: "2026-09-01", buchen: true });
    const u = await umsatz({ name: "Fachbuch Musterstadt", zweck: "Rate 2 zu Rechnung F-1999" });
    expect((await abgleich(u)).posten).toEqual(["document:F-1998", "document:F-1999"]);
    expect(await gefunden(id)).toEqual([]);
  });

  it("vergleicht mit dem besten von mehreren gebuchten Belegen", async () => {
    const id = await beleg();
    await beleg({ nummer: "F-1997", datum: "2026-08-01", buchen: true });
    await beleg({ nummer: "F-1998", buchen: true });
    const u = await umsatz({ name: "Fachbuch Musterstadt" });
    expect((await abgleich(u)).posten).toEqual(["document:F-1998", "document:F-1997"]);
    expect(await gefunden(id)).toEqual([]);
  });

  it("zeigt die Miete, deren Zweck nur nebenbei Monat und USt einer offenen Voranmeldung nennt", async () => {
    const id = await beleg();
    await sql`insert into vat_returns (year, month, status, kz81, kz86, kz66, kz83, sent_at) values (2026, 11, 'sent', 0, 0, 0, 85600, now())`;
    const u = await umsatz({ name: "Fachbuch Musterstadt", zweck: "Miete 11/2026 zzgl. USt" });
    expect((await abgleich(u)).posten[0]).toMatch(/^ustva/);
    expect(await gefunden(id)).toEqual([u]);
  });

  it("zeigt keine Überweisung auf das eigene Privatkonto, die der Bankabgleich als Privatentnahme vorschlägt", async () => {
    const id = await beleg();
    await konto("Privatkonto", "DE44500105175407324931", "privat");
    const u = await umsatz({ name: "Erika Beispiel", iban: "DE44500105175407324931" });
    expect((await abgleich(u)).direkt).toBe("privat");
    expect(await gefunden(id)).toEqual([]);
  });

  it("zeigt keine Umsatzsteuer-Zahlung, die der Bankabgleich der Voranmeldung zuordnet", async () => {
    const id = await beleg();
    await sql`insert into vat_returns (year, month, status, kz81, kz86, kz66, kz83, sent_at) values (2026, 10, 'sent', 0, 0, 0, 8560, now())`;
    const u = await umsatz({ name: "Finanzamt Regensburg", zweck: "USt 10/2026" });
    expect((await abgleich(u)).posten[0]).toMatch(/^ustva/);
    expect(await gefunden(id)).toEqual([]);
  });

  it("zeigt die Erstattung an der Gutschrift, auch wenn eine eigene Rechnung dieselbe Nummer trägt", async () => {
    const id = await beleg();
    const [kunde] = await sql`insert into contacts (name, strasse, plz, ort) values ('Kunde GmbH', 'Kundenweg 2', '10115', 'Berlin') returning id`;
    const draft = await invoices.createDraft(actor, {
      ...{
        contactId: String(kunde!.id),
        issueDate: "2026-11-02",
        serviceFrom: "2026-11-02",
        serviceTo: null,
        paymentTermDays: 14,
        format: "zugferd",
        note: "",
      },
      lines: [{ description: "Schulung", quantity: 1000, unit: "Psch.", unitPrice: 80_000, taxRate: 700 }],
    });
    const rechnung = await invoices.finalizeInvoice(actor, draft.id, kleinunternehmerStand);
    const eingang = await umsatz({ betrag: 8560, name: "Fachbuch Musterstadt", zweck: `Erstattung zu Rechnung ${rechnung.number}` });
    expect((await abgleich(eingang)).posten).toEqual([`invoice:${rechnung.number}`]);
    expect(await gefunden(id, { gross: -8560 })).toEqual([eingang]);
  });

  it("§ 13b: Die Steuerberatung sucht wie das Formular mit dem Netto", async () => {
    const id = await beleg();
    await sql`update documents set reverse_charge = 'eu', gross = net where id = ${id}`;
    const u = await umsatz({ betrag: -8000 });
    expect((await bank.umsaetzeZumGespeichertenBeleg(id)).treffer.map((t) => t.umsatz.id)).toEqual([u]);
  });

  it("PayPal mit Referenz, der Einkauf im PayPal-Konto bleibt, die Lastschrift der Bank fehlt", async () => {
    const id = await beleg();
    const paypal = await konto("PayPal", null, "zahlungsdienstleister", "paypal");
    const referenz = "1049876543210";
    await umsatz({ name: "PayPal Europe S.a.r.l. et Cie S.C.A", referenz });
    await umsatz({ betrag: 8560, name: "Bankgutschrift", auf: paypal, referenz });
    const einkauf = await umsatz({ name: "Fachbuch Musterstadt", auf: paypal });
    expect(await gefunden(id)).toEqual([einkauf]);
  });

  it("zeigt am gebuchten, privat bezahlten Beleg nichts, obwohl der Umsatz frei ist", async () => {
    const id = await beleg();
    await sql`update documents set payment = 'privat' where id = ${id}`;
    await documents.bookDocument(actor, id);
    await umsatz({ name: "Fachbuch Musterstadt" });
    expect(await gefunden(id)).toEqual([]);
  });

  it("vergleicht das Datum auch mit der Fälligkeit aus dem Formular", async () => {
    const id = await beleg();
    await umsatz();
    const [treffer] = (await frage(id, { documentDate: "2026-10-20", dueDate: "2026-12-04" })).treffer;
    expect(treffer?.gruende).toEqual(["Betrag stimmt exakt", "Datum passt (± 5 Tage)"]);
  });

  it("erkennt die Rechnungsnummer aus dem Formular im Verwendungszweck, auch bei privat", async () => {
    const id = await beleg();
    const u = await umsatz({ zweck: "Rechnung F-2077" });
    expect(await gefunden(id, { payment: "privat" })).toEqual([]);
    expect(await gefunden(id, { payment: "privat", invoiceNumber: "F-2077" })).toEqual([u]);
  });

  it("wertet die abweichende IBAN der E-Rechnung erst nach der Entscheidung für sie", async () => {
    const [kontakt] = await sql`insert into contacts (name, iban) values ('Fachbuch Musterstadt', 'DE12500105170648489890') returning id`;
    const id = await beleg();
    const andere = "DE02100100100006820101";
    await sql`update documents set extracted_by = 'xrechnung', extraction = ${JSON.stringify({ iban: andere })}::text::jsonb, supplier_contact_id = ${kontakt!.id} where id = ${id}`;
    const u = await umsatz({ iban: andere });
    const eingaben = { payment: "privat" as const, supplierContactId: String(kontakt!.id) };
    expect(await gefunden(id, eingaben)).toEqual([]);
    await sql`insert into document_iban_decisions (document_id, kontakt_iban, rechnungs_iban, wahl, decided_by)
      values (${id}, 'DE12500105170648489890', ${andere}, 'e-rechnung', 'test-user')`;
    expect(await gefunden(id, eingaben)).toEqual([u]);
  });
});

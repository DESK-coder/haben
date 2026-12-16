import { computeUstva } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/*
 * Abgabe vermerken mit Rundungsdifferenz (#2646): Eine Kanzlei meldet mit DATEV die gebuchte Steuer zu Kz 81, Haben
 * rechnet sie aus der Bemessungsgrundlage in vollen Euro. Trifft Kz 83 laut Protokoll bei einer berechneten Anmeldung genau
 * Kz 83 aus der gebuchten Steuer, nimmt der Vermerk den Wert aus dem Protokoll an; Posten und Abgleich laufen über ihn.
 * SKR03 und SKR04, Ist und Soll, Zahllast und Erstattung.
 */

function dkbCsv(rows: string[][]) {
  const header = `"Girokonto";"DE12 1203 0000 1234 5678 90"\n""\n`;
  const columns = `"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n`;
  return new TextEncoder().encode(`${header + columns + rows.map((r) => r.map((c) => `"${c}"`).join(";")).join("\n")}\n`);
}

/** Läuft einmal direkt nach dem nächsten saveDraft, wie eine Buchung, die zwischen Entwurf und Festschreiben committet */
const nachEntwurf = vi.hoisted(() => ({ aktion: null as null | (() => Promise<unknown>) }));
vi.mock("./vat.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./vat.ts")>();
  return {
    ...original,
    saveDraft: async (...args: Parameters<typeof original.saveDraft>) => {
      const entwurf = await original.saveDraft(...args);
      const aktion = nachEntwurf.aktion;
      nachEntwurf.aktion = null;
      if (aktion) await aktion();
      return entwurf;
    },
  };
});

const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4\n% ${text}\n%%EOF\n`);

describe.skipIf(!testDatabaseUrl)("Abgabe vermerken mit Rundungsdifferenz (Postgres)", () => {
  let vat: typeof import("./vat.ts");
  let vermerk: typeof import("./vermerk.ts");
  let zahlung: typeof import("./zahlung.ts");
  let gesendet: typeof import("./gesendet-pruefen.ts");
  let bank: typeof import("../bank/index.ts");
  let invoices: typeof import("../rechnungen/index.ts");
  let contacts: typeof import("../stammdaten/contacts.ts");
  let documents: typeof import("../belege/documents.ts");
  let mcpTools: typeof import("../mcp/tools.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  const oktober = { year: 2026, month: 10 };

  beforeAll(async () => {
    sql = await setupTestDb();
    vat = await import("./vat.ts");
    vermerk = await import("./vermerk.ts");
    zahlung = await import("./zahlung.ts");
    gesendet = await import("./gesendet-pruefen.ts");
    bank = await import("../bank/index.ts");
    invoices = await import("../rechnungen/index.ts");
    contacts = await import("../stammdaten/contacts.ts");
    documents = await import("../belege/documents.ts");
    mcpTools = await import("../mcp/tools.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function firma(kontenrahmen: "SKR03" | "SKR04", versteuerung: "ist" | "soll") {
    await leeren(sql)`truncate vat_return_filings, vat_return_submissions, vat_returns, allocations, bank_transactions, bank_imports,
      bank_accounts, journal_lines, journal_entries, document_amounts, documents, invoice_lines, invoices, invoice_number_counters,
      contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', ${versteuerung}, ${kontenrahmen})`;
  }

  /** Rechnung zu 19 %; bei Ist mit Zahlungseingang im Zeitraum */
  async function rechnung(net: number, issueDate: string, versteuerung: "ist" | "soll") {
    const contact = await contacts.createContact(actor, {
      kundennummer: "",
      name: "Nordwerk Software GmbH",
      strasse: "Hafenstraße 5",
      plz: "20457",
      ort: "Hamburg",
      land: "DE",
      email: "a@b.example",
      ustId: "",
      iban: "",
      leitwegId: "",
      defaultFormat: null,
    });
    const draft = await invoices.createDraft(actor, {
      contactId: contact.id,
      issueDate,
      serviceFrom: null,
      serviceTo: null,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      lines: [{ description: "Leistung", quantity: 1000, unit: "Psch." as const, unitPrice: net, taxRate: 1900 }],
    });
    const invoice = await invoices.finalizeInvoice(actor, draft.id, kleinunternehmerStand);
    if (versteuerung === "ist") {
      const purpose = `Rechnung ${invoice.number}`;
      const betrag = (invoice.gross / 100).toFixed(2).replace(".", ",");
      const tag = `${issueDate.slice(8, 10)}.${issueDate.slice(5, 7)}.${issueDate.slice(2, 4)}`;
      const row = [tag, tag, "Gebucht", "Nordwerk Software GmbH", "Testfirma", purpose, "Eingang", "DE02100100100006820101", betrag, "", "", ""];
      await bank.importStatement(actor, { bytes: dkbCsv([row]), filename: `${invoice.number}.csv` }, null);
      const [tx] = await sql`select id from bank_transactions where purpose = ${purpose}`;
      await bank.allocate(actor, { kind: "invoice", transactionId: tx!.id as string, invoiceId: invoice.id, amount: invoice.gross });
    }
    return invoice;
  }

  async function beleg(date: string, net: number, tax: number) {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, net % 256, tax % 256, 7]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: "b.jpg" });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Hetzner Online GmbH",
        supplierUstId: "",
        invoiceNumber: `R${net}`,
        documentDate: date,
        dueDate: null,
        category: "edv",
        payment: "bank",
        note: "",
        amounts: [{ taxRate: 1900, net, tax }],
      }),
    );
    await documents.bookDocument(actor, id);
  }

  const abgabe = (kz83: number, transferTicket = "et9k3m2x7q4w8z1a") => ({
    filedOn: "2026-11-09",
    transferTicket,
    kz83,
    file: { bytes: pdf(`Übermittlungsprotokoll ${transferTicket}`), filename: "UStVA_2026-10_Protokoll.pdf" },
  });

  it.each([
    // 1.000,90 € netto: gebuchte Steuer 190,17 €, aus 1.000 € Bemessungsgrundlage 190,00 €
    ["SKR03", "soll", "zahllast", 19_000, 19_017],
    // Dazu 380,00 € Vorsteuer: Erstattung, laut Protokoll 189,83 € statt 190,00 €
    ["SKR04", "ist", "erstattung", -19_000, -18_983],
  ] as const)(
    "%s, %s, %s: Vermerk nimmt Kz 83 laut Protokoll an; Posten, Bankabgleich und Abgleich laufen über sie",
    async (kontenrahmen, versteuerung, fall, berechnet, laut) => {
      await firma(kontenrahmen, versteuerung);
      await rechnung(100_090, "2026-10-05", versteuerung);
      if (fall === "erstattung") await beleg("2026-10-10", 200_000, 38_000);
      const draft = await vat.saveDraft(actor, oktober, { mode: "berechnet" });
      expect(draft.kz83).toBe(berechnet);

      const sent = await vermerk.vermerkeAbgabe(actor, draft.id, abgabe(laut), "2026-11-09");
      expect(sent).toMatchObject({ status: "sent", kz83: laut, kz81: 100_000 });
      const [filing] = await vermerk.filingsFor([draft.id]);
      expect(filing!.kz83).toBe(laut);
      // Festgeschrieben mit Kz 83 laut Protokoll: Die Sperre greift wie sonst
      await expect(sql`update vat_returns set kz83 = ${berechnet} where id = ${draft.id}`).rejects.toThrow(/festgeschrieben/);

      expect((await zahlung.ustvaPosten()).posten).toEqual([expect.objectContaining({ vatReturnId: draft.id, betrag: laut, offen: laut })]);
      expect(await zahlung.ustvaOpenItems()).toEqual([expect.objectContaining({ id: draft.id, open: -laut })]);
      // Auch der KI-Assistent sieht bei der gesendeten Anmeldung Kz 83 laut Protokoll
      const liste = (await mcpTools.MCP_TOOLS.find((t) => t.name === "ustva_ausfuellliste")!.run({ zeitraum: "2026-10" }, { today: "2026-11-10" })) as {
        zumVergleich: { bezeichnung: string; wert: string }[];
      };
      expect(liste.zumVergleich.at(-1)!.wert).toBe((laut / 100).toFixed(2).replace(".", ","));

      // Die angenommene Rundung ist keine Abweichung; eine spätere Buchung in den Zeitraum fällt weiter auf
      expect(await gesendet.gesendeteAbweichungen([2026])).toEqual([]);
      if (fall === "zahllast") {
        await rechnung(10_000, "2026-10-20", versteuerung);
        expect(await gesendet.gesendeteAbweichungen([2026])).toEqual([
          { period: oktober, feld: "Kz 81", gesendet: 100_000, journal: 110_000 },
          { period: oktober, feld: "Kz 83", gesendet: 19_017, journal: 20_900 },
        ]);
      } else {
        await beleg("2026-10-12", 10_000, 1_900);
        expect(await gesendet.gesendeteAbweichungen([2026])).toEqual([
          { period: oktober, feld: "Kz 66", gesendet: 38_000, journal: 39_900 },
          { period: oktober, feld: "Kz 83", gesendet: -18_983, journal: -20_900 },
        ]);
      }
    },
    30_000,
  );

  it("SKR04, soll: Ohne Vermerk gesendet fällt jede Abweichung in Kz 83 auf, auch die gebuchte Steuer", async () => {
    await firma("SKR04", "soll");
    await rechnung(100_090, "2026-10-05", "soll");
    const draft = await vat.saveDraft(actor, oktober, { mode: "berechnet" });
    // So stünde eine über ERiC gesendete Anmeldung da, deren Kz 83 Haben nach einer Codeänderung heute anders rechnet
    await sql`update vat_returns set kz83 = 19017, status = 'sent', sent_at = now() where id = ${draft.id}`;
    expect(await gesendet.gesendeteAbweichungen([2026])).toEqual([{ period: oktober, feld: "Kz 83", gesendet: 19_017, journal: 19_000 }]);
  });

  it("SKR03, soll: Die Rundung gilt fest mit dem Vermerk; rechnet Haben Kz 83 später anders, fällt das auch bei einer vermerkten Anmeldung auf", async () => {
    await firma("SKR03", "soll");
    await rechnung(100_000, "2026-10-05", "soll");
    const draft = await vat.saveDraft(actor, oktober, { mode: "berechnet" });
    expect(draft.kz83).toBe(19_000);
    // So stünde eine vermerkte Anmeldung da, deren Kz 83 laut Protokoll genau der damaligen Rechnung entsprach (240,00 €,
    // also ohne Rundung) und die Haben nach einer Codeänderung heute aus denselben Kennzahlen mit 190,00 € rechnet.
    // Festgeschrieben mit dem Vermerk in einer Transaktion, wie vermerkeAbgabe es tut
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      await tx`insert into vat_return_filings (vat_return_id, filed_on, transfer_ticket, kz83, filename, sha256, size)
        values (${draft.id}, '2026-11-09', 'et9k3m2x7q4w8z1a', 24000, 'Protokoll.pdf', ${"a".repeat(64)}, 42)`;
      await tx`update vat_returns set kz83 = 24000, computed = jsonb_set(computed, '{kz83}', '24000'), status = 'sent',
        transfer_ticket = 'et9k3m2x7q4w8z1a', sent_at = now(), locked_at = now(), updated_at = now() where id = ${draft.id}`;
    });
    expect(await gesendet.gesendeteAbweichungen([2026])).toEqual([{ period: oktober, feld: "Kz 83", gesendet: 24_000, journal: 19_000 }]);
  }, 30_000);

  it("SKR03, soll: 50,00 € Abweichung lehnt der Vermerk ab wie bisher, die Anmeldung bleibt Entwurf", async () => {
    await firma("SKR03", "soll");
    await rechnung(100_090, "2026-10-05", "soll");
    const draft = await vat.saveDraft(actor, oktober, { mode: "berechnet" });
    await expect(vermerk.vermerkeAbgabe(actor, draft.id, abgabe(24_000), "2026-11-09")).rejects.toThrow(
      "Kz 83 laut Protokoll (240,00 €) weicht von der Voranmeldung (190,00 €) ab. Gemeldet ist also etwas anderes; passe die Anmeldung an (Werte von Hand ändern, mit Begründung) und vermerke dann.",
    );
    expect((await sql`select status, kz83 from vat_returns where id = ${draft.id}`)[0]).toMatchObject({ status: "draft", kz83: 19_000 });
    expect(await vermerk.filingsFor([draft.id])).toEqual([]);
  });

  it.each([
    // Haben 190,00 €, gebucht 190,17 €: 190,05 € ist keins von beiden, etwa ein Tippfehler beim Abtippen
    ["SKR03", "soll", "zahllast", 19_005],
    // Haben −190,00 €, gebucht −189,83 €
    ["SKR04", "ist", "erstattung", -18_995],
  ] as const)(
    "%s, %s, %s: Eine Kz 83, die weder Haben noch der gebuchten Steuer entspricht, lehnt der Vermerk ab",
    async (kontenrahmen, versteuerung, fall, laut) => {
      await firma(kontenrahmen, versteuerung);
      await rechnung(100_090, "2026-10-05", versteuerung);
      if (fall === "erstattung") await beleg("2026-10-10", 200_000, 38_000);
      const draft = await vat.saveDraft(actor, oktober, { mode: "berechnet" });
      await expect(vermerk.vermerkeAbgabe(actor, draft.id, abgabe(laut), "2026-11-09")).rejects.toThrow(/weicht von der Voranmeldung/);
      expect((await sql`select status from vat_returns where id = ${draft.id}`)[0]).toMatchObject({ status: "draft" });
      expect(await vermerk.filingsFor([draft.id])).toEqual([]);
    },
    30_000,
  );

  it("SKR03, soll: Bucht jemand zwischen Entwurf und Festschreiben, gilt die gebuchte Steuer nur zu den festgeschriebenen Kennzahlen", async () => {
    await firma("SKR03", "soll");
    await rechnung(100_090, "2026-10-05", "soll");
    const draft = await vat.saveDraft(actor, oktober, { mode: "berechnet" });
    expect(draft.kz83).toBe(19_000);
    // Während des Vermerks kommt eine Rechnung über 100,90 € netto dazu: gebucht 190,17 € + 19,17 € = 209,34 €. Die
    // Anmeldung, die der Vermerk festschreibt, hat aber noch Kz 81 = 1.000 € und Kz 83 = 190,00 €
    nachEntwurf.aktion = () => rechnung(10_090, "2026-10-06", "soll");
    const ergebnis = await vermerk.vermerkeAbgabe(actor, draft.id, abgabe(20_934), "2026-11-09").catch((error: unknown) => error);
    const [row] = await sql`select status, kz81, kz83, computed from vat_returns where id = ${draft.id}`;
    if (row!.status === "sent") {
      // Festgeschrieben nur mit den Kennzahlen, zu denen 209,34 € die gebuchte Steuer sind: 1.101 € und 209,19 €
      expect({ kz81: row!.kz81, gerechnet: (row!.computed as { kz83: number }).kz83 }).toEqual({ kz81: 110_100, gerechnet: 20_919 });
    } else {
      expect(ergebnis).toBeInstanceOf(Error);
      expect(await vermerk.filingsFor([draft.id])).toEqual([]);
    }
  }, 30_000);

  it("SKR04, ist: Werte von Hand müssen Kz 83 genau treffen; die Rundung gilt nur für berechnete Anmeldungen", async () => {
    await firma("SKR04", "ist");
    const draft = await vat.saveDraft(actor, oktober, { mode: "manuell", kz81: 100_000, kz86: 0, kz66: 0, reason: "Werte des Steuerbüros" });
    expect(draft.kz83).toBe(19_000);
    await expect(vermerk.vermerkeAbgabe(actor, draft.id, abgabe(19_017), "2026-11-09")).rejects.toThrow(/weicht von der Voranmeldung/);
    expect(await vermerk.vermerkeAbgabe(actor, draft.id, abgabe(19_000), "2026-11-09")).toMatchObject({ status: "sent", kz83: 19_000 });
  });

  it("SKR04, soll: Bei Werten von Hand ist die Überschreibung keine Rundung; der Abgleich vergleicht die beim Speichern gerechneten Werte", async () => {
    await firma("SKR04", "soll");
    // Aus den Buchungen 1.000 € und 190,00 €, von Hand 1.500 € und 285,00 €
    await rechnung(100_090, "2026-10-05", "soll");
    const draft = await vat.saveDraft(actor, oktober, { mode: "manuell", kz81: 150_000, kz86: 0, kz66: 0, reason: "Werte des Steuerbüros" });
    expect(draft).toMatchObject({ kz83: 28_500, computed: expect.objectContaining({ kz83: 19_000 }) });
    await vermerk.vermerkeAbgabe(actor, draft.id, abgabe(28_500), "2026-11-09");
    // Seit dem Vermerk keine Buchung: nichts weicht ab, die 95,00 € der Überschreibung zählen nicht als Rundung
    expect(await gesendet.gesendeteAbweichungen([2026])).toEqual([]);
  }, 30_000);

  it("SKR03, soll: Die Berichtigung beginnt mit Kz 83 aus ihren Kennzahlen, ihr Posten ist die Differenz zum Protokoll", async () => {
    await firma("SKR03", "soll");
    await rechnung(100_090, "2026-10-05", "soll");
    const draft = await vat.saveDraft(actor, oktober, { mode: "berechnet" });
    await vermerk.vermerkeAbgabe(actor, draft.id, abgabe(19_017), "2026-11-09");

    const correction = await vat.createCorrection(actor, oktober);
    expect(correction.kz83).toBe(computeUstva(correction).kz83);
    expect(correction.kz83).toBe(19_000);
    // Mit derselben Rundung vermerkt: kein Posten über 0 €, es bleibt die Zahllast laut erstem Protokoll
    const berichtigt = await vermerk.vermerkeAbgabe(actor, correction.id, abgabe(19_017, "etBERICHTIGUNG1"), "2026-11-09");
    expect(berichtigt.kz83).toBe(19_017);
    expect((await zahlung.ustvaPosten()).posten).toEqual([expect.objectContaining({ vatReturnId: draft.id, betrag: 19_017 })]);
  });
});

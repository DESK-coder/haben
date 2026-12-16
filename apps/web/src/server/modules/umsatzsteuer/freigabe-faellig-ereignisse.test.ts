import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/* Wartende Freigabe der Vorsteuer (#693, #2201): Ereignisse am Beleg vor und nach ihrem Tag. Software-Lizenz 100,00 € netto, 19,00 € Vorsteuer. */
describe.skipIf(!testDatabaseUrl)("Wartende Freigabe der Vorsteuer: Ereignisse (#2201)", () => {
  let figures: typeof import("./vat-figures.ts");
  let umsatzsteuer: typeof import("./index.ts");
  let bank: typeof import("../bank/index.ts");
  let documents: typeof import("../belege/documents.ts");
  let sql: postgres.Sql;
  const actor = "freigabe-faellig-ereignisse";
  let lauf = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    figures = await import("./vat-figures.ts");
    umsatzsteuer = await import("./index.ts");
    bank = await import("../bank/index.ts");
    documents = await import("../belege/documents.ts");
  }, 60_000);

  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    await sql?.end();
  });

  const amTag = (tag: string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${tag}T12:00:00Z`) });
  const faellige = async (heute: string) => {
    amTag(heute);
    const { gebucht, fehler } = await umsatzsteuer.runDueFreigaben(heute);
    expect(fehler).toEqual([]);
    return gebucht;
  };

  async function firma(journalAb = 2025) {
    await leeren(sql)`truncate document_cancellations, document_settlements, vat_returns, vat_return_submissions, year_closings,
      write_offs, allocations, cash_entries, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries,
      document_amounts, document_splits, documents, contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban,
        versteuerung, kontenrahmen, rechtsform, kleinunternehmer, payment_term_days, journal_ab)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', 'soll', 'SKR03', 'einzelunternehmen', false, 14, ${journalAb})`;
  }

  async function beleg(input: { datum: string; von: string; bis: string }) {
    lauf++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 61, lauf % 251, Math.floor(lauf / 251)]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `lizenz-${lauf}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Lizenzhaus Beispiel GmbH",
        supplierUstId: "",
        invoiceNumber: `L-${lauf}`,
        documentDate: input.datum,
        dueDate: null,
        serviceFrom: input.von,
        serviceTo: input.bis,
        category: "edv",
        payment: "bank",
        note: "",
        privateShare: 0,
        amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
      }),
    );
    await documents.bookDocument(actor, id);
    return id;
  }

  async function zahlung(documentId: string, betrag: number, datum: string) {
    const euro = (Math.abs(betrag) / 100).toFixed(2).replace(".", ",");
    const [jahr, monat, tag] = datum.split("-");
    const d = `${tag}.${monat}.${jahr!.slice(2)}`;
    const csv =
      `"Girokonto";"DE89 3704 0044 0532 0130 00"\n\n` +
      `"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n` +
      `"${d}";"${d}";"Gebucht";"Testfirma";"Lizenzhaus Beispiel GmbH";"Lizenz ${++lauf}";"Ausgang";"DE02100100100006820101";"-${euro}";"";"";""\n`;
    await bank.importStatement(actor, { bytes: new TextEncoder().encode(csv), filename: `zahlung-${lauf}.csv` }, null);
    const [umsatz] = await sql`select id from bank_transactions order by created_at desc limit 1`;
    await bank.allocate(actor, { kind: "document", transactionId: umsatz!.id as string, documentId, amount: betrag });
    const [zuordnung] = await sql`select id from allocations where transaction_id = ${umsatz!.id as string} and reverses_id is null`;
    return zuordnung!.id as string;
  }

  const kz66 = async (year: number, month: number) => (await figures.computeVatFigures({ year, month })).kz66;
  const buchungenAb = async (tag: string) => Number((await sql`select count(*)::int as n from journal_entries where date >= ${tag}`)[0]!.n);
  const zwischenkonto = async () =>
    Number((await sql`select coalesce(sum(debit - credit), 0)::int as s from journal_lines where account in ('1548', '1434')`)[0]!.s);

  it("Hälfte im Dezember bezahlt, Aufhebung im Februar vor dem Lauf: Dezember 9,50, Januar 9,50, Februar null", async () => {
    await firma();
    amTag("2026-12-10");
    const id = await beleg({ datum: "2026-12-10", von: "2027-01-01", bis: "2027-01-31" });
    const zuordnung = await zahlung(id, -5_950, "2026-12-15");
    // Der Rest wartet auf den Lauf, auch nach der Zahlung im Dezember
    expect(await buchungenAb("2027-01-01")).toBe(0);
    amTag("2027-02-10");
    await bank.reverseAllocation(actor, zuordnung, "2027-02-10");
    expect(await faellige("2027-02-10")).toBe(0);
    expect([await kz66(2026, 12), await kz66(2027, 1), await kz66(2027, 2)]).toEqual([950, 950, 0]);
    expect(await zwischenkonto()).toBe(0);
  });

  it("Storno nach dem Tag, bevor der Lauf gebucht hat (Dezember gemeldet): Januar 19,00, Februar -19,00", async () => {
    await firma();
    amTag("2026-12-10");
    const id = await beleg({ datum: "2026-12-10", von: "2027-01-01", bis: "2027-01-31" });
    await sql`insert into vat_returns (year, month, status, source, sent_at, locked_at) values (2026, 12, 'sent', 'manuell', now(), now())`;
    amTag("2027-02-10");
    const cancellation = await import("../belege/cancellation.ts");
    await cancellation.cancelDocument(actor, id, { reason: "Falsch erfasst" }, "2027-02-10");
    expect(await faellige("2027-02-10")).toBe(0);
    expect([await kz66(2027, 1), await kz66(2027, 2)]).toEqual([1_900, -1_900]);
    expect(await zwischenkonto()).toBe(0);
  });

  it("Jahr der Ausführung abgeschlossen: die Zahlung danach gibt die Vorsteuer frei", async () => {
    await firma();
    amTag("2025-12-10");
    await beleg({ datum: "2025-12-10", von: "2026-01-01", bis: "2026-01-31" });
    await sql`insert into year_closings (year) values (2026)`;
    amTag("2027-01-10");
    expect(await faellige("2027-01-10")).toBe(0);
    await zahlung((await sql`select id from documents`)[0]!.id as string, -11_900, "2027-01-10");
    expect(await kz66(2027, 1)).toBe(1_900);
    expect(await zwischenkonto()).toBe(0);
  });
});

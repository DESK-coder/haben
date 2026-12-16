import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "./test-kontierung.ts";

/*
 * Bar oder privat bezahlte Belege mit § 13b im Monat der Entstehung (#2147): Der Beleg wird zum Tag gebucht, an dem die
 * Steuer entsteht, gegen Verbindlichkeiten; die Zahlung (Verbindlichkeiten an Kasse bzw. Privateinlage) zum Belegdatum,
 * Herkunft „belegzahlung“. So zählt die Steuer im richtigen Monat, Ausgabe in der EÜR und Kassenbuch bleiben beim Tag
 * der Zahlung (§ 11 Abs. 2 EStG). Erfundener Fall: Cloud-Dienst aus dem EU-Ausland, 1.000,00 € netto zu 19 %.
 */
describe.skipIf(!testDatabaseUrl)("§ 13b bar oder privat bezahlt: Beleg zum Tag der Entstehung, Zahlung zum Belegdatum (#2147)", () => {
  let figures: typeof import("../umsatzsteuer/vat-figures.ts");
  let reports: typeof import("../auswertungen/reports.ts");
  let abgleich: typeof import("../auswertungen/abgleich.ts");
  let vorgang: typeof import("../auswertungen/abgleich-vorgang.ts");
  let documents: typeof import("./documents.ts");
  let cancellation: typeof import("./cancellation.ts");
  let cash: typeof import("../bank/cash.ts");
  let sql: postgres.Sql;
  const actor = "belegzahlung";
  let lauf = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    figures = await import("../umsatzsteuer/vat-figures.ts");
    reports = await import("../auswertungen/reports.ts");
    abgleich = await import("../auswertungen/abgleich.ts");
    vorgang = await import("../auswertungen/abgleich-vorgang.ts");
    documents = await import("./documents.ts");
    cancellation = await import("./cancellation.ts");
    cash = await import("../bank/cash.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function firma(kontenrahmen: "SKR03" | "SKR04" = "SKR03", versteuerung: "ist" | "soll" = "ist") {
    await leeren(sql)`truncate document_cancellations, vat_returns, vat_return_submissions, year_closings, write_offs, allocations,
      cash_entries, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries, document_amounts, document_splits,
      documents, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen, journal_ab)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY',
              ${versteuerung}, ${kontenrahmen}, 2026)`;
  }

  async function beleg(input: { datum: string; payment: "kasse" | "privat"; von?: string; bis?: string | null; netto?: number; rc?: "eu" | "ig_erwerb" }) {
    lauf++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 95, lauf % 251, Math.floor(lauf / 251)]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `bz-${lauf}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Beispiel Cloud Ltd.",
        supplierUstId: input.rc === "ig_erwerb" ? "ATU12345675" : "",
        invoiceNumber: `BZ-${lauf}`,
        documentDate: input.datum,
        dueDate: null,
        serviceFrom: input.von ?? "2026-10-01",
        serviceTo: input.bis === undefined ? "2026-10-31" : input.bis,
        category: input.rc === "ig_erwerb" ? "wareneinkauf" : "software",
        payment: input.payment,
        note: "",
        reverseCharge: input.rc ?? "eu",
        currency: "EUR",
        exchangeRate: null,
        // Die Steuer nach § 13b rechnet Haben beim Speichern selbst aus Netto und Satz
        amounts: [{ taxRate: 1900, net: input.netto ?? 100_000, tax: 0 }],
      }),
    );
    await documents.bookDocument(actor, id);
    return id;
  }

  /** Buchungen zum Beleg ohne Gegenbuchungen: Herkunft, Datum und Summe je Konto */
  async function buchungen(id: string) {
    return sql`select e.source_type, e.date::text as date, sum(l.debit)::int as soll
      from journal_entries e join journal_lines l on l.entry_id = e.id
      where e.reverses_id is null and (e.source_id = ${id} or e.source_id in (select id from cash_entries where document_id = ${id}))
      group by e.id, e.source_type, e.date order by e.date, e.source_type`;
  }

  async function kz46(year: number, month: number) {
    return (await figures.computeVatFigures({ year, month })).kz46;
  }

  const software = async (year: number) => (await reports.euerForYear(year)).ausgaben.find((l) => l.key === "ausgabe:software")?.amount ?? 0;

  async function ohneAbweichung(year: number) {
    expect((await abgleich.euerAbgleich(year)).zeilen.filter((z) => z.journal !== z.quelle)).toEqual([]);
    expect(await vorgang.vorgangZeilen(year)).toEqual([]);
  }

  for (const kontenrahmen of ["SKR03", "SKR04"] as const) {
    for (const versteuerung of ["ist", "soll"] as const) {
      it(`${kontenrahmen}, ${versteuerung}: privat bezahlt, Leistung im Dezember, Rechnung im Januar: Steuer im Dezember, Ausgabe im Januar`, async () => {
        await firma(kontenrahmen, versteuerung);
        const id = await beleg({ datum: "2027-01-10", payment: "privat", von: "2026-12-01", bis: "2026-12-31" });
        expect(await buchungen(id)).toEqual([
          { source_type: "document", date: "2026-12-31", soll: 119_000 },
          { source_type: "belegzahlung", date: "2027-01-10", soll: 100_000 },
        ]);
        expect([await kz46(2026, 12), await kz46(2027, 1)]).toEqual([100_000, 0]);
        expect([await software(2026), await software(2027)]).toEqual([0, 100_000]);
        await ohneAbweichung(2026);
        await ohneAbweichung(2027);
      });
    }
  }

  it("bar bezahlt: Kassenbuch und Kassenkonto am Belegdatum, die Kassenzeile hängt an der Zahlung", async () => {
    await firma();
    await cash.createCashEntry(actor, { kind: "einlage", date: "2026-10-01", amount: 200_000 }, "2026-10-01");
    const id = await beleg({ datum: "2026-11-03", payment: "kasse" });
    expect(await buchungen(id)).toEqual([
      { source_type: "document", date: "2026-10-31", soll: 119_000 },
      { source_type: "belegzahlung", date: "2026-11-03", soll: 100_000 },
    ]);
    const [zeile] = await sql`select c.date::text as date, c.amount, e.source_type from cash_entries c join journal_entries e on e.id = c.journal_entry_id
      where c.document_id = ${id}`;
    expect(zeile).toMatchObject({ date: "2026-11-03", amount: -100_000, source_type: "belegzahlung" });
    expect([await kz46(2026, 10), await kz46(2026, 11)]).toEqual([100_000, 0]);
    expect(await software(2026)).toBe(100_000);
    await ohneAbweichung(2026);
  });

  it("Storno nimmt Beleg und Zahlung zurück, bar mit Gegenzeile im Kassenbuch", async () => {
    await firma();
    await cash.createCashEntry(actor, { kind: "einlage", date: "2026-10-01", amount: 200_000 }, "2026-10-01");
    const bar = await beleg({ datum: "2026-11-03", payment: "kasse" });
    const privat = await beleg({ datum: "2026-11-03", payment: "privat" });
    await cancellation.cancelDocument(actor, bar, {}, "2026-11-20");
    await cancellation.cancelDocument(actor, privat, {}, "2026-11-20");
    // Privat zum Datum der Belegbuchung zurück (Oktober noch nicht gemeldet); bar immer am Tag des Stornos, weil das
    // Kassenbuch in der Reihenfolge der Tage geführt wird (cancellationDate): dessen Steuer mindert den November
    expect([await kz46(2026, 10), await kz46(2026, 11)]).toEqual([100_000, -100_000]);
    expect(await software(2026)).toBe(0);
    const offen = await sql`select e.source_type, count(*)::int as n from journal_entries e where e.source_id in (${bar}, ${privat})
      or e.source_id in (select id from cash_entries where document_id = ${bar}) group by e.source_type order by e.source_type`;
    // Je Beleg Buchung und Zahlung samt Gegenbuchung
    expect(offen).toEqual([
      { source_type: "belegzahlung", n: 4 },
      { source_type: "document", n: 4 },
    ]);
    expect(
      (
        await sql`select coalesce(sum(amount), 0)::int as saldo from cash_entries where document_id = ${bar} or reverses_id in
      (select id from cash_entries where document_id = ${bar})`
      )[0]?.saldo,
    ).toBe(0);
    await ohneAbweichung(2026);
  });

  it("Storno im Folgejahr: Ausgabe im Jahr der Zahlung bleibt, der Storno mindert das neue Jahr", async () => {
    await firma();
    const id = await beleg({ datum: "2026-11-03", payment: "privat" });
    // Oktober und November gemeldet: der Storno vom 10.01. bleibt im neuen Jahr (cancellationDate)
    await sql`insert into vat_returns (year, month, status, kz81, kz86, kz66, kz83, sent_at) values (2026, 10, 'sent', 0, 0, 0, 0, now()),
      (2026, 11, 'sent', 0, 0, 0, 0, now())`;
    await cancellation.cancelDocument(actor, id, {}, "2027-01-10");
    expect([await software(2026), await software(2027)]).toEqual([100_000, -100_000]);
    await ohneAbweichung(2026);
    await ohneAbweichung(2027);
  });

  it("mit Privatanteil: EÜR und Gegenprobe nach der DATEV-Formel ohne Abweichung", async () => {
    await firma();
    lauf++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 96, lauf % 251, Math.floor(lauf / 251)]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `bz-${lauf}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Beispiel Cloud Ltd.",
        supplierUstId: "",
        invoiceNumber: `BZ-${lauf}`,
        documentDate: "2026-11-03",
        dueDate: null,
        serviceFrom: "2026-10-01",
        serviceTo: "2026-10-31",
        category: "software",
        payment: "privat",
        note: "",
        privateShare: 30,
        reverseCharge: "eu",
        currency: "EUR",
        exchangeRate: null,
        amounts: [{ taxRate: 1900, net: 100_000, tax: 0 }],
      }),
    );
    await documents.bookDocument(actor, id);
    expect(await software(2026)).toBe(70_000);
    await ohneAbweichung(2026);
  });

  it("mit DATEV-Personenkonten und ohne Lieferanten aus den Kontakten: eine Buchung zum Belegdatum wie bisher", async () => {
    await firma();
    await sql`update company set datev_personenkonten_ab = 2026`;
    const id = await beleg({ datum: "2026-11-03", payment: "privat" });
    expect(await buchungen(id)).toEqual([{ source_type: "document", date: "2026-11-03", soll: 119_000 }]);
  });

  it("Erwerb privat bezahlt, Lieferung im Oktober, Rechnung im Januar: Kz 89 im November, Ausgabe im Januar", async () => {
    await firma();
    const id = await beleg({ datum: "2027-01-10", payment: "privat", rc: "ig_erwerb", von: "2026-10-20", bis: null });
    expect(await buchungen(id)).toEqual([
      { source_type: "document", date: "2026-11-30", soll: 119_000 },
      { source_type: "belegzahlung", date: "2027-01-10", soll: 100_000 },
    ]);
    expect((await figures.computeVatFigures({ year: 2026, month: 11 })).kz89).toBe(100_000);
    await ohneAbweichung(2026);
    await ohneAbweichung(2027);
  });

  it("Gutschrift und Rechnung im Monat der Leistung: eine Buchung zum Belegdatum wie bisher", async () => {
    await firma();
    const gutschrift = await beleg({ datum: "2026-11-03", payment: "privat", netto: -20_000 });
    const gleicherMonat = await beleg({ datum: "2026-10-31", payment: "privat" });
    expect(await buchungen(gutschrift)).toEqual([{ source_type: "document", date: "2026-11-03", soll: 23_800 }]);
    expect(await buchungen(gleicherMonat)).toEqual([{ source_type: "document", date: "2026-10-31", soll: 119_000 }]);
  });
});

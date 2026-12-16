import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "./test-kontierung.ts";

/*
 * Bauleistung im Inland nach § 13b (#1934) bar oder privat bezahlt, wie Drittland (#2147): Der Beleg wird zum Tag gebucht,
 * an dem die Steuer entsteht (Rechnung, spätestens Ablauf des Monats nach der Leistung, § 13b Abs. 2 UStG), die Zahlung zum
 * Belegdatum. Erfundener Fall: Montage im Oktober, 1.000,00 € netto zu 19 %, Rechnung vom 10.12.
 */
describe.skipIf(!testDatabaseUrl)("§ 13b Bauleistung im Inland bar oder privat bezahlt (Postgres, #1934)", () => {
  let figures: typeof import("../umsatzsteuer/vat-figures.ts");
  let reports: typeof import("../auswertungen/reports.ts");
  let abgleich: typeof import("../auswertungen/abgleich.ts");
  let vorgang: typeof import("../auswertungen/abgleich-vorgang.ts");
  let documents: typeof import("./documents.ts");
  let cancellation: typeof import("./cancellation.ts");
  let cash: typeof import("../bank/cash.ts");
  let sql: postgres.Sql;
  const actor = "belegzahlung-bau";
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

  async function beleg(input: {
    datum: string;
    payment: "kasse" | "privat";
    von?: string;
    bis?: string | null;
    netto?: number;
    rc?: "eu" | "ig_erwerb" | "bau" | "drittland";
  }) {
    lauf++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 95, lauf % 251, Math.floor(lauf / 251)]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `bz-${lauf}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: input.rc === "bau" ? "Beispiel Montagebau GmbH" : "Beispiel Cloud Ltd.",
        supplierUstId: input.rc === "ig_erwerb" ? "ATU12345675" : input.rc === "bau" ? "DE123456788" : "",
        invoiceNumber: `BZ-${lauf}`,
        documentDate: input.datum,
        dueDate: null,
        serviceFrom: input.von ?? "2026-10-01",
        serviceTo: input.bis === undefined ? "2026-10-31" : input.bis,
        category: input.rc === "ig_erwerb" ? "wareneinkauf" : input.rc === "bau" ? "fremdleistung" : "software",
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

  async function ohneAbweichung(year: number) {
    expect((await abgleich.euerAbgleich(year)).zeilen.filter((z) => z.journal !== z.quelle)).toEqual([]);
    expect(await vorgang.vorgangZeilen(year)).toEqual([]);
  }

  const kz = async (year: number, month: number) => {
    const f = await figures.computeVatFigures({ year, month });
    return [f.kz84, f.kz85, f.kz67, f.kz46];
  };
  const ausgabe = async (year: number, key: string) => (await reports.euerForYear(year)).ausgaben.find((l) => l.key === key)?.amount ?? 0;
  for (const kontenrahmen of ["SKR03", "SKR04"] as const) {
    for (const versteuerung of ["ist", "soll"] as const) {
      for (const payment of ["privat", "kasse"] as const) {
        it(`${kontenrahmen}, ${versteuerung}, ${payment}: Bauleistung im Oktober, Rechnung im Dezember: Steuer im November (Monat nach der Leistung)`, async () => {
          await firma(kontenrahmen, versteuerung);
          if (payment === "kasse") await cash.createCashEntry(actor, { kind: "einlage", date: "2026-10-01", amount: 200_000 }, "2026-10-01");
          const id = await beleg({ datum: "2026-12-10", payment, rc: "bau" });
          expect(await buchungen(id)).toEqual([
            { source_type: "document", date: "2026-11-30", soll: 119_000 },
            { source_type: "belegzahlung", date: "2026-12-10", soll: 100_000 },
          ]);
          expect([await kz(2026, 10), await kz(2026, 11), await kz(2026, 12)]).toEqual([
            [0, 0, 0, 0],
            [100_000, 19_000, 19_000, 0],
            [0, 0, 0, 0],
          ]);
          expect(await ausgabe(2026, "ausgabe:fremdleistung")).toBe(100_000);
          await ohneAbweichung(2026);
          await cancellation.cancelDocument(actor, id, {}, "2026-12-20");
          expect(await ausgabe(2026, "ausgabe:fremdleistung")).toBe(0);
          await ohneAbweichung(2026);
        });
      }
    }
  }
  it("Vorausrechnung über die Bank: Bau wie Drittland, Steuer im Belegmonat, keine Parkkonten", async () => {
    await firma();
    const ids: Record<string, string> = {};
    for (const rc of ["bau", "drittland"] as const) {
      lauf++;
      const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 96, lauf % 251, 7]);
      const { id } = await documents.uploadDocument(actor, { bytes, filename: `vr-${lauf}.jpg` });
      await documents.updateDocument(
        actor,
        id,
        mitKontierung({
          supplierName: rc === "bau" ? "Beispiel Montagebau GmbH" : "Example Inc.",
          supplierUstId: rc === "bau" ? "DE123456788" : "",
          invoiceNumber: `VR-${lauf}`,
          documentDate: "2026-10-10",
          dueDate: null,
          serviceFrom: "2026-12-01",
          serviceTo: "2026-12-31",
          category: "fremdleistung",
          payment: "bank",
          note: "",
          reverseCharge: rc,
          currency: "EUR",
          exchangeRate: null,
          amounts: [{ taxRate: 1900, net: 100_000, tax: 0 }],
        }),
      );
      await documents.bookDocument(actor, id);
      ids[rc] = id;
    }
    const zeilen = async (id: string) =>
      (
        await sql`select e.date::text as date, l.account, l.debit, l.credit, l.tax_code from journal_entries e join journal_lines l on l.entry_id = e.id where e.source_id = ${id} order by l.account`
      ).map((r) => ({ ...r, tax_code: r.tax_code === "RC13bInland" ? "RC" : r.tax_code === "RC13bDrittland" ? "RC" : r.tax_code }));
    expect(await zeilen(ids.bau!)).toEqual(await zeilen(ids.drittland!));
    expect([await kz(2026, 10), await kz(2026, 12)]).toEqual([
      [200_000, 38_000, 38_000, 0],
      [0, 0, 0, 0],
    ]);
  });
});

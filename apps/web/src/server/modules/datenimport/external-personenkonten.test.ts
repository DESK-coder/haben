import {
  ACCOUNTS,
  invoicePaymentPosting,
  invoicePosting,
  totalsFromTaxes,
  type Kontenrahmen,
  type PostingLine,
  type Rechtsform,
  type Versteuerung,
} from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import type { ExternalImport } from "./external-schema.ts";

/*
 * Debitoren und Kreditoren im Belegimport (#2777): Viele Programme exportieren eine Rechnung auf das Personenkonto
 * (DATEV-Kontenrahmen 2026, S. 36: Debitoren 10000–69999, Kreditoren 70000–99999) statt auf das Sammelkonto. In der EÜR
 * wirkt sie wie dort erst mit ihrer Zahlung (§ 11 Abs. 1 und 2 EStG), im Gesamtumsatz nach § 19 UStG ebenso. Jeder Fall läuft zur Gegenprobe auch über das
 * Sammelkonto. Erfundene Beträge.
 */
describe.skipIf(!testDatabaseUrl)("Belegimport: Personenkonten als offene Posten (Postgres, #2777)", () => {
  let sql: postgres.Sql;
  let imports: typeof import("./external-import.ts");
  let reports: typeof import("../auswertungen/index.ts");
  let vat: typeof import("../umsatzsteuer/index.ts");
  let database: typeof import("../../db/index.ts");
  const totals = totalsFromTaxes([{ rate: 1900, base: 100000, tax: 19000 }]);
  type Journal = Extract<ExternalImport["entries"][number], { kind: "journal" }>;
  type Zeile = Pick<PostingLine, "account" | "debit" | "credit"> & Partial<Pick<PostingLine, "taxCode" | "basis">>;
  const entry = (externalId: string, date: string, lines: readonly Zeile[], settles?: string): Journal => ({
    kind: "journal",
    externalId,
    date,
    description: `Erfundener Prüffall ${externalId}`,
    lines: lines.map(({ basis, ...line }) => ({ ...line, ...(basis == null ? {} : { basis }) })),
    ...(settles ? { settles } : {}),
  });
  const run = (entries: Journal[], kontenrahmen: Kontenrahmen) =>
    imports.runExternalImport("import-pruefung", { version: 2, source: "pruefung-2777", kontenrahmen, entries }, async () => new Uint8Array());

  beforeAll(async () => {
    sql = await setupTestDb();
    imports = await import("./external-import.ts");
    reports = await import("../auswertungen/index.ts");
    vat = await import("../umsatzsteuer/index.ts");
    database = await import("../../db/index.ts");
  }, 30000);
  afterAll(async () => {
    await database?.closeDatabase();
    await sql?.end();
  });

  async function reset(kr: Kontenrahmen, mode: Versteuerung, rechtsform: Rechtsform) {
    await leeren(sql)`truncate company, journal_entries, external_imports, lexoffice_imports, vat_returns, vat_frequencies, cash_entries cascade`;
    await sql`insert into company (id,name,strasse,plz,ort,email,steuernummer,bundesland,iban,versteuerung,kontenrahmen,rechtsform)
      values (1,'Erfundener Testbetrieb','Musterweg 1','93047','Regensburg','test@example.com','198/113/10010','BY','DE89370400440532013000',${mode},${kr},${rechtsform})`;
  }
  type Euer = Awaited<ReturnType<typeof reports.euerForYear>>;
  const software = (euer: Euer) => euer.ausgaben.find((l) => l.key === "ausgabe:software")?.amount ?? 0;
  const income = (euer: Euer) => euer.einnahmen.find((l) => l.key === "einnahmenSteuerpflichtig")?.amount ?? 0;
  /** Posten des Gesamtumsatzes nach § 19 UStG aus dem Journal */
  const journalUmsatz = async (year: number) => (await reports.gesamtumsatzForYear(year)).items.filter((i) => i.source === "journal");

  /** Abgleich ohne ungeklärte Zahlung und mit demselben Gewinn nach der DATEV-Formel wie aus den Zeilen der EÜR */
  async function stimmig(year: number) {
    const abgleich = await reports.euerAbgleich(year);
    expect(abgleich.hinweise.join(" ")).not.toMatch(/Zahlungsbezug/);
    const formel = abgleich.zeilen.find((z) => z.posten === "EÜR: Gewinn nach der DATEV-Formel");
    expect(formel).toBeDefined();
    expect(formel!.journal).toBe(formel!.quelle);
  }

  // Anlass im Issue: Einzelunternehmen, SKR04, Ist; dazu GbR, SKR03, Soll
  for (const [kr, mode, rechtsform] of [
    ["SKR04", "ist", "einzelunternehmen"],
    ["SKR03", "soll", "gbr"],
  ] as const) {
    const a = ACCOUNTS[kr];
    const softwareKonto = kr === "SKR03" ? "4964" : "6837";
    for (const konto of ["70001", a.verbindlichkeiten]) {
      const eingang = entry("er-1", "2026-05-04", [
        { account: softwareKonto, debit: 20000, credit: 0 },
        { account: konto, debit: 0, credit: 20000 },
      ]);
      const zahlung = (settles?: string) =>
        entry(
          "zahlung-1",
          "2026-06-15",
          [
            { account: konto, debit: 20000, credit: 0 },
            { account: a.bank, debit: 0, credit: 20000 },
          ],
          settles,
        );

      it(`${kr}/${mode}/${rechtsform}: Rechnung auf ${konto} zählt mit der Zahlung im Juni, nicht im Mai`, async () => {
        await reset(kr, mode, rechtsform);
        await run([eingang, zahlung("er-1")], kr);
        const euer = await reports.euerForYear(2026);
        expect(software(euer)).toBe(20000);
        expect(euer.monthly.ausgaben[4]).toBe(0);
        expect(euer.monthly.ausgaben[5]).toBe(20000);
        await stimmig(2026);
      });

      it(`${kr}/${mode}/${rechtsform}: ohne Zahlungsbezug auf ${konto} schätzt die EÜR nichts und der Abgleich nennt die Zahlung`, async () => {
        await reset(kr, mode, rechtsform);
        await run([eingang, zahlung()], kr);
        expect(software(await reports.euerForYear(2026))).toBe(0);
        expect((await reports.euerAbgleich(2026)).hinweise.join(" ")).toMatch(/1 Import-Buchungen .* keinen Zahlungsbezug/);
      });
    }
  }

  // Debitor über den Jahreswechsel: Einnahme im Jahr des Zuflusses (§ 11 Abs. 1 EStG)
  for (const [kr, mode, rechtsform] of [
    ["SKR03", "ist", "einzelunternehmen"],
    ["SKR04", "soll", "gbr"],
  ] as const) {
    const a = ACCOUNTS[kr];
    for (const konto of ["10001", a.forderungen]) {
      const auf = (lines: readonly PostingLine[]) => lines.map((l) => (l.account === a.forderungen ? { ...l, account: konto } : l));

      it(`${kr}/${mode}/${rechtsform}: Rechnung auf ${konto} vom Dezember zählt in der EÜR des Folgejahres`, async () => {
        await reset(kr, mode, rechtsform);
        await run(
          [
            entry("ar-1", "2026-12-10", auf(invoicePosting(totals, kr, mode))),
            entry("zahlung-ar-1", "2027-01-12", auf(invoicePaymentPosting(totals, 119000, kr, mode)), "ar-1"),
          ],
          kr,
        );
        const [vorher, nachher] = [await reports.euerForYear(2026), await reports.euerForYear(2027)];
        expect(income(vorher)).toBe(0);
        expect(income(nachher)).toBe(100000);
        expect(vorher.monthly.einnahmen[11]).toBe(0);
        expect(nachher.monthly.einnahmen[0]).toBe(100000);
        // Die Umsatzsteuer bleibt, wie die Zeilen des Pakets sie buchen: Soll mit der Rechnung, Ist mit der Zahlung
        expect((await vat.computeVatFigures({ year: 2026, month: 12 })).kz81).toBe(mode === "soll" ? 100000 : 0);
        expect((await vat.computeVatFigures({ year: 2027, month: 1 })).kz81).toBe(mode === "ist" ? 100000 : 0);
        await stimmig(2026);
        await stimmig(2027);
        // § 19 Abs. 2 UStG: Der Gesamtumsatz nimmt das Entgelt aus der Zahlung und leitet das Netto aus der Rechnung ab
        expect(await journalUmsatz(2026)).toEqual([]);
        expect(await journalUmsatz(2027)).toEqual([expect.objectContaining({ occurredOn: "2027-01-12", gross: 119000, net: 100000, basisSource: "derived" })]);
      });

      it(`${kr}/${mode}/${rechtsform}: eine Rechnung auf ${konto} ohne Zahlung ist noch kein Umsatz`, async () => {
        await reset(kr, mode, rechtsform);
        await run([entry("ar-1", "2026-12-10", auf(invoicePosting(totals, kr, mode)))], kr);
        expect(await journalUmsatz(2026)).toEqual([]);
      });
    }
  }
});

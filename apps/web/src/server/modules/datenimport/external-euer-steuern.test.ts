import { ACCOUNTS, type Kontenrahmen, type Versteuerung } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import type { ExternalImport } from "./external-schema.ts";

describe.skipIf(!testDatabaseUrl)("Steueranteile importierter Teilzahlungen in der EÜR (Postgres, #3262)", () => {
  let sql: postgres.Sql;
  let imports: typeof import("./external-import.ts");
  let reports: typeof import("../auswertungen/index.ts");
  let database: typeof import("../../db/index.ts");

  beforeAll(async () => {
    sql = await setupTestDb();
    imports = await import("./external-import.ts");
    reports = await import("../auswertungen/index.ts");
    database = await import("../../db/index.ts");
  }, 30_000);
  afterAll(async () => {
    await database?.closeDatabase();
    await sql?.end();
  });

  async function reset(kr: Kontenrahmen, mode: Versteuerung, kleinunternehmer = false) {
    await leeren(sql)`truncate company, audit_log, audit_chain, journal_entries, external_imports, lexoffice_imports cascade`;
    await sql`insert into company (id,name,versteuerung,kontenrahmen,rechtsform,kleinunternehmer)
      values (1,'Erfundener Testbetrieb',${mode},${kr},'einzelunternehmen',${kleinunternehmer})`;
  }

  type ExternalJournal = Extract<ExternalImport["entries"][number], { kind: "journal" }>;
  const buchung = (externalId: string, date: string, lines: ExternalJournal["lines"], settles?: string): ExternalJournal => ({
    kind: "journal",
    externalId,
    date,
    description: `Erfunden: ${externalId}`,
    lines,
    ...(settles ? { settles } : {}),
  });
  const satz = (soll: string, haben: string, betrag: number) => [
    { account: soll, debit: betrag, credit: 0 },
    { account: haben, debit: 0, credit: betrag },
  ];
  const importieren = (kontenrahmen: Kontenrahmen, entries: ExternalJournal[]) =>
    imports.runExternalImport("euer-test", { version: 2, source: "kanzlei", kontenrahmen, entries }, async () => new Uint8Array());

  for (const [kr, mode, eu] of [
    ["SKR03", "ist", "1767"],
    ["SKR04", "soll", "3817"],
  ] as const) {
    const a = ACCOUNTS[kr];
    const rechnung = buchung("rechnung", "2026-10-01", [
      { account: a.forderungen, debit: 12_000, credit: 0 },
      { account: a.erloeseSonder.eu_sonstige, debit: 0, credit: 10_000 },
      { account: eu, debit: 0, credit: 2_000 },
    ]);

    it(`${kr}/${mode}: Teilzahlung über Geldtransit enthält den bezahlten Anteil der EU-Umsatzsteuer`, async () => {
      await reset(kr, mode);
      await importieren(kr, [
        rechnung,
        buchung("teilzahlung", "2026-11-02", satz(a.geldtransit, a.forderungen, 6_000), "rechnung"),
        buchung("auszahlung", "2026-11-03", satz(a.bank, a.geldtransit, 6_000)),
      ]);
      const { zeilen, hinweise } = await reports.euerAbgleich(2026);
      expect(zeilen.find((z) => z.posten === "EÜR: Gewinn nach der DATEV-Formel")).toMatchObject({ journal: 6_000, quelle: 6_000 });
      expect(hinweise).toContainEqual(expect.stringContaining(eu));
      const euer = await reports.euerForYear(2026);
      expect(euer.einnahmen.find((z) => z.key === "einnahmenSteuerfrei")?.amount).toBe(6_000);
    });

    it.each([false, true])(`${kr}/${mode}: Monatswerte ohne EU-Umsatzsteuer bei Teilzahlung und Rückzahlung (Kleinunternehmer %s)`, async (ku) => {
      await reset(kr, mode, ku);
      await importieren(kr, [
        rechnung,
        buchung("teilzahlung", "2026-11-02", satz(a.bank, a.forderungen, 6_000), "rechnung"),
        buchung("rueckzahlung", "2026-12-03", satz(a.forderungen, a.bank, 1_200), "rechnung"),
      ]);
      const euer = await reports.euerForYear(2026);
      expect(euer.gewinn).toBe(4_800);
      const zeile = ku ? "einnahmenKleinunternehmer" : "einnahmenSteuerfrei";
      expect(euer.einnahmen.find((z) => z.key === zeile)?.amount).toBe(4_800);
      expect(euer.monthly.einnahmen.slice(9)).toEqual([0, 5_000, -1_000]);
      expect(euer.monthly.einnahmen.reduce((summe, betrag) => summe + betrag, 0)).toBe(4_000);
    });

    it(`${kr}/${mode}: halbe Zahlung einer Rechnung mit zwei Steuersätzen enthält die halbe Umsatzsteuer`, async () => {
      await reset(kr, mode);
      const ust = kr === "SKR03" ? "1770" : "3800";
      await importieren(kr, [
        buchung("rechnung", "2026-10-01", [
          { account: a.forderungen, debit: 2_278, credit: 0 },
          { account: a.erloese[1900], debit: 0, credit: 1_006 },
          { account: ust, debit: 0, credit: 191 },
          { account: a.erloese[700], debit: 0, credit: 1_010 },
          { account: ust, debit: 0, credit: 71 },
        ]),
        buchung("teilzahlung", "2026-11-02", satz(a.bank, a.forderungen, 1_139), "rechnung"),
      ]);
      // Die Hälfte von 20,16 € netto und 2,62 € Steuer ist ohne Rundung darstellbar.
      const euer = await reports.euerForYear(2026);
      expect(euer.einnahmen.find((z) => z.key === "vereinnahmteUst")?.amount).toBe(131);
      expect(euer.monthly.einnahmen[10]).toBe(1_008);
    });

    it(`${kr}/${mode}: halbe Zahlung bei zwei EU-Steuersätzen ergibt den halben Nettoerlös`, async () => {
      await reset(kr, mode);
      await importieren(kr, [
        buchung("rechnung", "2026-10-01", [
          { account: a.forderungen, debit: 2_318, credit: 0 },
          { account: a.erloeseSonder.eu_sonstige, debit: 0, credit: 1_005 },
          { account: eu, debit: 0, credit: 201 },
          { account: a.erloeseSonder.eu_sonstige, debit: 0, credit: 1_011 },
          { account: eu, debit: 0, credit: 101 },
        ]),
        buchung("teilzahlung", "2026-11-02", satz(a.bank, a.forderungen, 1_159), "rechnung"),
      ]);
      // 20 % und 10 % ergeben zusammen 3,02 € Steuer auf 20,16 € netto.
      const euer = await reports.euerForYear(2026);
      expect(euer.gewinn).toBe(1_159);
      expect(euer.monthly.einnahmen[10]).toBe(1_008);
    });

    it(`${kr}/${mode}: Zeile 13 umfasst die EU-Leistung samt Steuer und lässt Inlandsumsätze außen vor`, async () => {
      await reset(kr, mode, true);
      await importieren(kr, [
        rechnung,
        buchung("teilzahlung", "2026-11-02", satz(a.bank, a.forderungen, 6_000), "rechnung"),
        buchung("rueckzahlung", "2026-12-03", satz(a.forderungen, a.bank, 1_200), "rechnung"),
        buchung("gemischt", "2026-12-04", [
          { account: a.bank, debit: 1_600, credit: 0 },
          { account: a.erloeseSonder.eu_sonstige, debit: 0, credit: 1_000 },
          { account: eu, debit: 0, credit: 200 },
          { account: a.erloeseSonder.kleinunternehmer, debit: 0, credit: 400 },
        ]),
      ]);
      const { euerYear } = await import("../jahreserklaerung/index.ts");
      const euer = await euerYear(2026);
      expect(euer.gewinn).toBe(6_400);
      expect(euer.figures).toMatchObject({ kleinunternehmer: 6_400, kleinunternehmerAbzuege: 6_000 });
      expect((await reports.gesamtumsatzForYear(2026)).included).toBe(0);
    });

    it.each([false, true])(`${kr}/${mode}: Umsatzrendite der Form 43 ohne ausgewiesene EU-Umsatzsteuer (Kleinunternehmer %s)`, async (ku) => {
      await reset(kr, mode, ku);
      await importieren(kr, [
        rechnung,
        buchung("teilzahlung", "2026-11-02", satz(a.bank, a.forderungen, 6_000), "rechnung"),
        buchung("gebuehren", "2026-11-03", satz(a.nebenkostenGeldverkehr, a.bank, 1_000)),
      ]);
      const zeitraum = { von: "2026-01-01", bis: "2026-12-31" };
      const bwa = await reports.bwaExport({ zeitraum, vergleich: "keiner", leer: false }, "2027-01-01");
      expect(bwa.zeilen.find((z) => z.key === "gewinnEuer")?.betrag).toBe(5_000);
      expect(bwa.kennzahlen.zeitraum.find((z) => z.key === "umsatzrendite")?.wert).toBe(8_000);
      expect(bwa.nachweis.find((z) => z.key === "erloese")?.posten).toMatchObject([{ konto: a.erloeseSonder.eu_sonstige, betrag: 5_000 }]);
      expect(bwa.nachweis.find((z) => z.key === "umsatzsteuer")?.posten).toMatchObject([{ konto: eu, betrag: 1_000 }]);
    });

    it(`${kr}/ist: Teilzahlung über Geldtransit zählt die Umsatzsteuer trotz Umbuchung nur einmal`, async () => {
      await reset(kr, "ist");
      // DATEV EÜR 2026, SKR03 S. 8 und SKR04 S. 11: vom Sammelkonto „nicht fällig“ auf „Umsatzsteuer 19 %“.
      const nichtFaellig = kr === "SKR03" ? "1760" : "3810";
      await importieren(kr, [
        buchung("rechnung", "2026-10-01", [
          { account: a.forderungen, debit: 11_900, credit: 0 },
          { account: a.erloese[1900], debit: 0, credit: 10_000 },
          { account: nichtFaellig, debit: 0, credit: 1_900 },
        ]),
        buchung("teilzahlung", "2026-11-02", [...satz(a.geldtransit, a.forderungen, 5_950), ...satz(nichtFaellig, a.ust[1900], 950)], "rechnung"),
        buchung("auszahlung", "2026-11-03", satz(a.bank, a.geldtransit, 5_950)),
      ]);
      const { zeilen } = await reports.euerAbgleich(2026);
      expect(zeilen.find((z) => z.posten === "EÜR: Gewinn nach der DATEV-Formel")).toMatchObject({ journal: 5_950, quelle: 5_950 });
      const euer = await reports.euerForYear(2026);
      expect(euer.einnahmen.find((z) => z.key === "vereinnahmteUst")?.amount).toBe(950);
      expect(euer.monthly.einnahmen[10]).toBe(5_000);
    });
  }
});

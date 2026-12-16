import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

const actor = "test-user";

/*
 * Kapitalkonten je Gesellschafter (#2540): Anfangsstand + Gewinnanteil + Einlagen − Entnahmen = Endstand, der Anfangsstand
 * des Folgejahres; Einlagen und Entnahmen kommen von Beleg und manueller Buchung mit gewähltem Gesellschafter.
 */
describe.skipIf(!testDatabaseUrl)("GbR: Kapitalkonten je Gesellschafter (Postgres)", () => {
  let sql: postgres.Sql;
  let stammdaten: typeof import("../stammdaten/index.ts");
  let jahreserklaerung: typeof import("./index.ts");
  let buchhaltung: typeof import("../buchhaltung/index.ts");
  let documents: typeof import("../belege/documents.ts");
  let docSeq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    stammdaten = await import("../stammdaten/index.ts");
    jahreserklaerung = await import("./index.ts");
    buchhaltung = await import("../buchhaltung/index.ts");
    documents = await import("../belege/documents.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate cash_entries, allocations, document_cancellations, journal_lines, journal_entries, document_amounts, documents,
      annual_submissions, gbr_capital_openings, gbr_shares, gbr_partners, company cascade`;
  });

  async function firma(kontenrahmen: "SKR03" | "SKR04", versteuerung: "ist" | "soll") {
    await sql`insert into company (id, name, strasse, plz, ort, steuernummer, bundesland, rechtsform, kontenrahmen, versteuerung)
      values (1, 'Testgesellschaft GbR', 'Musterstraße 1', '93047', 'Regensburg', '198/113/10010', 'BY', 'gbr', ${kontenrahmen}, ${versteuerung})`;
    await stammdaten.saveGbrPartner(actor, { number: 1, name: "Testperson A" });
    await stammdaten.saveGbrPartner(actor, { number: 2, name: "Testperson B" });
  }

  /** Beleg über 119 € brutto (100 € netto, 19 %), optional mit einem Privatanteil von 20 € netto */
  async function beleg(payment: "bank" | "privat", privatanteil = false) {
    docSeq++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, docSeq % 256, Math.floor(docSeq / 256), 47]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `g${docSeq}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Bürobedarf Muster",
        supplierUstId: "",
        invoiceNumber: `G${docSeq}`,
        documentDate: "2025-03-10",
        dueDate: null,
        category: "sonstiges",
        payment,
        note: "",
        privateShare: 0,
        reverseCharge: null,
        amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
        positions: privatanteil
          ? [
              { category: "sonstiges", taxRate: 1900, net: 8_000 },
              { category: "privatentnahme", taxRate: 1900, net: 2_000 },
            ]
          : [],
      } as never),
    );
    return id;
  }

  /** Entnahme mit Umsatzsteuer gegen Erlös (unentgeltliche Wertabgabe), brutto auf dem Privatkonto */
  const entnahme = (privat: string, erloes: string, brutto: number, partnerNumber?: number, date = "2025-05-02") =>
    buchhaltung.createManualEntry(
      actor,
      {
        date,
        description: "Entnahme eines Gesellschafters",
        lines: [
          { account: privat, debit: brutto, credit: 0 },
          { account: erloes, debit: 0, credit: brutto, taxCode: "USt19" },
        ],
        partnerNumber,
      },
      "2026-01-15",
    );

  for (const [kontenrahmen, versteuerung, privat, erloes] of [
    ["SKR03", "ist", "1800", "8400"],
    ["SKR04", "soll", "2100", "4400"],
  ] as const) {
    it(`Kapitalkonten: Anfangsstand + Gewinnanteil + Einlagen − Entnahmen, Vortrag ins Folgejahr (${kontenrahmen}, ${versteuerung})`, async () => {
      await firma(kontenrahmen, versteuerung);
      await stammdaten.saveGbrShares(actor, 2025, [
        { partnerNumber: 1, weight: 1 },
        { partnerNumber: 2, weight: 1 },
      ]);
      await jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [
        { partnerNumber: 1, amount: 500_000 },
        { partnerNumber: 2, amount: -10_000 },
      ]);
      const id = await beleg("privat");
      await documents.bookDocument(actor, id, { gbrPartnerNumber: 2 });
      await entnahme(privat, erloes, 35_700, 1);
      // Gewinn laut EÜR auf zwei gleiche Teile; den Betrag rechnet die EÜR, hier zählt die Fortschreibung
      const gewinn = (await jahreserklaerung.euerYear(2025)).gewinn;
      expect(gewinn).not.toBe(0);
      const [anteilA, anteilB] = (await jahreserklaerung.gbrReport(2025, gewinn)).rows.map((r) => r.gewinnanteil!);
      expect(anteilA! + anteilB!).toBe(gewinn);
      const k2025 = await jahreserklaerung.gbrKapitalkonten(2025);
      expect(k2025.ohneSchluessel).toEqual([]);
      const endeA = 500_000 + anteilA! - 35_700;
      const endeB = -10_000 + anteilB! + 11_900;
      expect(k2025.konten).toEqual([
        { number: 1, name: "Testperson A", anfang: 500_000, anfangGespeichert: true, gewinnanteil: anteilA, einlagen: 0, entnahmen: 35_700, ende: endeA },
        { number: 2, name: "Testperson B", anfang: -10_000, anfangGespeichert: true, gewinnanteil: anteilB, einlagen: 11_900, entnahmen: 0, ende: endeB },
      ]);
      // 2026 ohne Buchungen und ohne Schlüssel: der Endstand von 2025 ist der Anfangsstand
      const k2026 = await jahreserklaerung.gbrKapitalkonten(2026);
      expect(k2026.konten.map((k) => [k.anfang, k.anfangGespeichert, k.ende])).toEqual([
        [endeA, false, endeA],
        [endeB, false, endeB],
      ]);
      // Ein gespeicherter Anfangsstand 2026 ersetzt den gerechneten; null löscht ihn wieder
      await jahreserklaerung.saveGbrCapitalOpenings(actor, 2026, [{ partnerNumber: 1, amount: 1_000 }]);
      expect((await jahreserklaerung.gbrKapitalkonten(2026)).konten[0]).toMatchObject({ anfang: 1_000, anfangGespeichert: true, ende: 1_000 });
      await jahreserklaerung.saveGbrCapitalOpenings(actor, 2026, [{ partnerNumber: 1, amount: null }]);
      expect((await jahreserklaerung.gbrKapitalkonten(2026)).konten[0]).toMatchObject({ anfang: endeA, anfangGespeichert: false });
    }, 60_000);
  }

  it("Kapitalkonten: ohne Schlüssel fehlt der Gewinnanteil und das Jahr wird genannt", async () => {
    await firma("SKR03", "ist");
    await entnahme("1800", "8400", 11_900, 2);
    const k = await jahreserklaerung.gbrKapitalkonten(2025);
    expect(k.ohneSchluessel).toEqual([2025]);
    expect(k.konten.map((konto) => [konto.number, konto.gewinnanteil, konto.ende])).toEqual([
      [1, 0, 0],
      [2, 0, -11_900],
    ]);
  }, 60_000);

  it("Kapitalkonten über zwei Jahre mit Gewinn und Schlüssel, ungerader Cent, einer mit und einer ohne Anfangsstand", async () => {
    await firma("SKR03", "ist");
    for (const year of [2024, 2025]) {
      await stammdaten.saveGbrShares(actor, year, [
        { partnerNumber: 1, weight: 1 },
        { partnerNumber: 2, weight: 1 },
      ]);
    }
    // Mit EÜR und Ist ist die vereinnahmte Umsatzsteuer Betriebseinnahme: Gewinn 1,01 €, auf zwei gleiche Teile 0,51 € und 0,50 €
    await entnahme("1800", "8400", 101, 1, "2024-06-01");
    await entnahme("1800", "8400", 23_800, 2, "2025-06-01");
    const g2024 = (await jahreserklaerung.euerYear(2024)).gewinn;
    const g2025 = (await jahreserklaerung.euerYear(2025)).gewinn;
    expect(g2024).toBe(101);
    expect(g2025).toBe(23_800);
    // Gesellschafter 1 hat einen gespeicherten Stand für 2025, Gesellschafter 2 keinen: Er rechnet ab dem ersten Buchungsjahr
    await jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [{ partnerNumber: 1, amount: 50_000 }]);
    const k2024 = await jahreserklaerung.gbrKapitalkonten(2024);
    // 2024 kennt den Stand von 2025 noch nicht: beide ab dem ersten Buchungsjahr mit 0 €
    expect(k2024.konten.map((k) => [k.number, k.anfang, k.gewinnanteil, k.entnahmen, k.ende])).toEqual([
      [1, 0, 51, 101, -50],
      [2, 0, 50, 0, 50],
    ]);
    const k2025 = await jahreserklaerung.gbrKapitalkonten(2025);
    expect(k2025.konten).toEqual([
      { number: 1, name: "Testperson A", anfang: 50_000, anfangGespeichert: true, gewinnanteil: 11_900, einlagen: 0, entnahmen: 0, ende: 61_900 },
      {
        number: 2,
        name: "Testperson B",
        anfang: 50,
        anfangGespeichert: false,
        gewinnanteil: 11_900,
        einlagen: 0,
        entnahmen: 23_800,
        ende: 50 + 11_900 - 23_800,
      },
    ]);
    // Die Anteile ergeben zusammen den Gewinn, auch mit dem ungeraden Cent
    expect((await jahreserklaerung.gbrReport(2024, g2024)).rows.map((r) => r.gewinnanteil)).toEqual([51, 50]);
    expect(k2025.ohneSchluessel).toEqual([]);
    expect(k2025.ohneZuordnung).toEqual([]);
    // Ein übergebener Gewinn gilt nur für das angefragte Jahr: Der Vortrag aus 2024 rechnet weiter mit der EÜR von 2024
    expect((await jahreserklaerung.gbrKapitalkonten(2025, 0)).konten.map((k) => [k.number, k.anfang, k.gewinnanteil])).toEqual([
      [1, 50_000, 0],
      [2, 50, 0],
    ]);
  }, 60_000);

  it("Kapitalkonten mit drei Gesellschaftern: der Restcent des Gewinns steht beim ersten, der Vortrag übernimmt jeden Endstand", async () => {
    await firma("SKR03", "ist");
    await stammdaten.saveGbrPartner(actor, { number: 3, name: "Testperson C" });
    await stammdaten.saveGbrShares(actor, 2025, [
      { partnerNumber: 1, weight: 1 },
      { partnerNumber: 2, weight: 1 },
      { partnerNumber: 3, weight: 1 },
    ]);
    // Gewinn 1,00 € auf drei gleiche Teile: 0,34 €, 0,33 € und 0,33 €
    await entnahme("1800", "8400", 100, 1);
    expect((await jahreserklaerung.euerYear(2025)).gewinn).toBe(100);
    const k2025 = await jahreserklaerung.gbrKapitalkonten(2025);
    expect(k2025.konten.map((k) => [k.number, k.anfang, k.gewinnanteil, k.entnahmen, k.ende])).toEqual([
      [1, 0, 34, 100, -66],
      [2, 0, 33, 0, 33],
      [3, 0, 33, 0, 33],
    ]);
    expect((await jahreserklaerung.gbrKapitalkonten(2026)).konten.map((k) => [k.number, k.anfang])).toEqual([
      [1, -66],
      [2, 33],
      [3, 33],
    ]);
  }, 60_000);

  it("Anfangsstand: Speichern, Ändern und Löschen stehen im Änderungsprotokoll, unverändert Speichern nicht; Leeren lehnt die Datenbank ab", async () => {
    await firma("SKR03", "ist");
    const protokoll = async () =>
      Object.fromEntries(
        (await sql`select action, count(*)::int as n from audit_log where table_name = 'gbr_capital_openings' group by action`).map((z) => [z.action, z.n]),
      ) as Record<string, number | undefined>;
    const vorher = await protokoll();
    const seitdem = async (action: string) => ((await protokoll())[action] ?? 0) - (vorher[action] ?? 0);
    const speichern = (amount: number | null) => jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [{ partnerNumber: 1, amount }]);
    await speichern(500);
    await speichern(700);
    await speichern(700);
    expect([await seitdem("INSERT"), await seitdem("UPDATE"), await seitdem("DELETE")]).toEqual([1, 1, 0]);
    await speichern(null);
    expect([await seitdem("INSERT"), await seitdem("UPDATE"), await seitdem("DELETE")]).toEqual([1, 1, 1]);
    await expect(sql`truncate gbr_capital_openings`).rejects.toThrow("gbr_capital_openings darf nicht geleert werden");
  }, 60_000);

  it("Kapitalkonten: Einlagen und Entnahmen ohne Gesellschafter fehlen dort und werden je Jahr genannt, auch im Vortrag", async () => {
    await firma("SKR04", "soll");
    await documents.bookDocument(actor, await beleg("privat"));
    await entnahme("2100", "4400", 35_700);
    const k2025 = await jahreserklaerung.gbrKapitalkonten(2025);
    expect(k2025.ohneZuordnung).toEqual([{ year: 2025, einlagen: 11_900, entnahmen: 35_700, stornoAus: [] }]);
    expect(k2025.konten.map((konto) => [konto.einlagen, konto.entnahmen])).toEqual([
      [0, 0],
      [0, 0],
    ]);
    // 2026 trägt den Stand von 2025 vor; die Lücke steckt darin und bleibt genannt
    expect((await jahreserklaerung.gbrKapitalkonten(2026)).ohneZuordnung).toEqual([{ year: 2025, einlagen: 11_900, entnahmen: 35_700, stornoAus: [] }]);
  }, 60_000);

  it("Anfangsstand: nur in der GbR, nur bekannte Gesellschafter, jeder einmal", async () => {
    await firma("SKR04", "soll");
    await expect(jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [{ partnerNumber: 9, amount: 1 }])).rejects.toThrow("Gesellschafter nicht gefunden.");
    await expect(
      jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [
        { partnerNumber: 1, amount: 1 },
        { partnerNumber: 1, amount: 2 },
      ]),
    ).rejects.toThrow("Jeden Gesellschafter einmal eintragen.");
    await expect(jahreserklaerung.saveGbrCapitalOpenings(actor, 1999, [{ partnerNumber: 1, amount: 1 }])).rejects.toThrow("Jahr ungültig.");
    // Meldungen auf Deutsch, auch für Grenzen des Schemas
    await expect(jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [{ partnerNumber: 1, amount: 100_000_000_001 }])).rejects.toThrow("Betrag zu groß.");
    await expect(jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [{ partnerNumber: 1, amount: 1.5 }])).rejects.toThrow("Betrag in ganzen Cent.");
    await expect(jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [{ partnerNumber: 0, amount: 1 }])).rejects.toThrow("Beteiligtennummer von 1 bis 9999.");
    await sql`update company set rechtsform = 'einzelunternehmen'`;
    await expect(jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [{ partnerNumber: 1, amount: 1 }])).rejects.toThrow(
      "Kapitalkonten je Gesellschafter gibt es nur in der GbR.",
    );
  }, 60_000);
});

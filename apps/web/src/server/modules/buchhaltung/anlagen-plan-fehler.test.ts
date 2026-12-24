import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * Ein Abschreibungsplan, der sich nicht rechnen lässt (#3922): Die AfA fehlt dann in EÜR und Bilanz. Haben nennt Anlage und
 * Grund beim Buchen der AfA, in der Jahreserklärung und im Jahresabschluss.
 */

describe.skipIf(!testDatabaseUrl)("Nicht berechenbarer Abschreibungsplan (Postgres)", () => {
  let assets: typeof import("./assets.ts");
  let jahre: typeof import("../jahreserklaerung/index.ts");
  let ebilanz: typeof import("../jahreserklaerung/ebilanz.ts");
  let abschluss: typeof import("../jahresabschluss/abschluss.ts");
  let stammdaten: typeof import("../stammdaten/index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  const heute = "2027-02-01";
  const grund = "„Kaputt“: Nutzungsdauer fehlt";

  beforeAll(async () => {
    sql = await setupTestDb();
    assets = await import("./assets.ts");
    jahre = await import("../jahreserklaerung/index.ts");
    ebilanz = await import("../jahreserklaerung/ebilanz.ts");
    abschluss = await import("../jahresabschluss/abschluss.ts");
    stammdaten = await import("../stammdaten/index.ts");
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
  });

  async function reset(rechtsform: "einzelunternehmen" | "gmbh" = "einzelunternehmen") {
    await leeren(
      sql,
    )`truncate audit_log, audit_chain, accounting_transitions, year_closings, asset_depreciations, assets, journal_lines, journal_entries, cost_centers, betriebe, company cascade`;
    await sql`insert into company (id, name, versteuerung, kontenrahmen, bundesland, rechtsform)
      values (1, 'Testfirma', 'ist', 'SKR03', 'BY', ${rechtsform})`;
  }

  /** Lineare Anlage; ohne Nutzungsdauer lässt sich ihr Plan nicht rechnen, die Datenbank lässt sie zu */
  const anlage = (name: string, months: number | null, acquisitionDate = "2026-03-01", disposalDate: string | null = null) =>
    sql`insert into assets (name, kind, method, account, acquisition_date, cost, useful_life_months, disposal_date)
      values (${name}, 'sonstiges', 'linear', '0490', ${acquisitionDate}, 120000, ${months}, ${disposalDate})`;

  const euerTexte = async (year: number) => (await jahre.annualOverview(year, heute)).euer.issues.filter((i) => i.text.includes("Abschreibungsplan"));

  it("AfA buchen nennt Anlage und Grund und bucht auch die übrigen nicht", async () => {
    await reset();
    await anlage("Gesund", 60);
    await anlage("Kaputt", null);
    await expect(assets.bookDepreciation(actor, 2026, heute)).rejects.toThrow(grund);
    expect(await sql`select * from asset_depreciations`).toHaveLength(0);
  });

  it("allein nennt sie den Grund statt „keine AfA“", async () => {
    await reset();
    await anlage("Kaputt", null);
    await expect(assets.bookDepreciation(actor, 2026, heute)).rejects.toThrow(grund);
  });

  it("die Anlage EÜR meldet sie als Fehler, die Liste lädt weiter", async () => {
    await reset();
    await anlage("Gesund", 60);
    await anlage("Kaputt", null);
    expect(await assets.listAssets(2026)).toHaveLength(2);
    expect(await euerTexte(2026)).toEqual([expect.objectContaining({ tone: "fehler", text: expect.stringContaining(grund) })]);
  });

  it("GmbH: Jahresabschluss und E-Bilanz melden sie", async () => {
    await reset("gmbh");
    await anlage("Kaputt", null);
    const fehler = expect.arrayContaining([expect.objectContaining({ tone: "fehler", text: expect.stringContaining(grund) })]);
    expect(await abschluss.jahresabschluss(2026, heute)).toMatchObject({ issues: fehler });
    expect((await ebilanz.ebilanzDaten(2026, await stammdaten.loadCompany())).issues).toEqual(fehler);
    await expect(abschluss.closeYear(actor, 2026, heute)).rejects.toThrow(grund);
  });

  it("ausgeschiedene, voll abgeschriebene und spätere Anlagen lösen nichts aus", async () => {
    await reset();
    await anlage("Gesund", 60);
    // Regulär leer in 2026: 2023 abgeschrieben bzw. 2024 ausgeschieden
    await anlage("Alt", 12, "2022-01-01");
    await anlage("Weg", 60, "2023-01-01", "2024-05-01");
    // Berührt 2026 nicht: vor dem Jahr ausgeschieden bzw. erst danach angeschafft
    await anlage("Kaputt weg", null, "2023-01-01", "2025-05-01");
    await anlage("Kaputt später", null, "2027-01-01");
    expect(await euerTexte(2026)).toEqual([]);
    expect((await assets.listAssets(2026)).map((a) => a.afaPlanFehler)).toEqual([null, null, null, null, null]);
    await sql`delete from assets where name in ('Alt', 'Weg')`;
    expect(await assets.bookDepreciation(actor, 2026, heute)).toEqual({ booked: 1, vehicles: 0 });
  });

  /** Lineare Anlage, deren steuerlicher Plan an einer Sonder-AfA außerhalb des Zeitraums scheitert, der handelsrechtliche nicht */
  const sonderAfaZuSpaet = () =>
    sql`insert into assets (name, kind, method, account, acquisition_date, cost, useful_life_months, special_depreciation)
      values ('Spät', 'sonstiges', 'linear', '0490', '2026-03-01', 120000, 60, ${JSON.stringify([{ year: 2040, amount: 100 }])}::text::jsonb)`;

  it("GmbH: ein nicht berechenbarer Steuerplan hält die handelsrechtliche AfA nicht auf, E-Bilanz und Abschluss melden ihn", async () => {
    await reset("gmbh");
    await sonderAfaZuSpaet();
    expect(await assets.bookDepreciation(actor, 2026, heute)).toEqual({ booked: 1, vehicles: 0 });
    const fehler = expect.arrayContaining([expect.objectContaining({ tone: "fehler", text: expect.stringContaining("„Spät“: ") })]);
    expect((await ebilanz.ebilanzDaten(2026, await stammdaten.loadCompany())).issues).toEqual(fehler);
    expect(await abschluss.jahresabschluss(2026, heute)).toMatchObject({ issues: fehler });
  });

  const fehlerMitGrund = expect.arrayContaining([expect.objectContaining({ tone: "fehler", text: expect.stringContaining(grund) })]);

  it("Gewinn für die Einkommensteuer meldet sie", async () => {
    await reset();
    await anlage("Kaputt", null);
    expect((await jahre.annualOverview(2026, heute)).est!.issues).toEqual(fehlerMitGrund);
  });

  it("Anlage EÜR je Betrieb meldet sie nur beim Betrieb der Anlage", async () => {
    await reset();
    await sql`update company set mehrere_betriebe = true`;
    await sql`insert into betriebe (name, einkunftsart, is_fallback, created_by) values ('Lehre', 'selbstaendig', true, 'test')`;
    const [kost] = await sql<{ id: string }[]>`with pv as (insert into betriebe (name, einkunftsart, is_fallback, created_by)
      values ('PV', 'gewerbe', false, 'test') returning id)
      insert into cost_centers (dimension, code, name, betrieb_id, created_by) select 'kost1', 'KPV', 'PV', id, 'test' from pv returning id`;
    await anlage("Gesund", 60);
    await sql`update assets set kost1_id = ${kost!.id}`;
    await anlage("Kaputt", null);
    const { betriebe } = (await jahre.annualOverview(2026, heute)).euer;
    expect(betriebe!.map((b) => [b.betrieb.name, b.issues.some((i) => i.text.includes(grund))]).sort()).toEqual([
      ["Lehre", true],
      ["PV", false],
    ]);
  });

  it("Einzelunternehmen mit Bilanz: der Gewinn für die Einkommensteuer meldet sie", async () => {
    await reset();
    // Die Datenbank nimmt den Bilanzstart nur zusammen mit der Eröffnung an
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', 'test:Bilanz', true)`;
      await tx`insert into accounting_transitions (year, kind, balances, corrections) values (2026, 'direkt', '[]', '[]')`;
      await tx`update company set bilanz_ab_jahr = 2026, bilanz_einstieg = 'direkt'`;
    });
    await anlage("Kaputt", null);
    expect((await jahre.annualOverview(2026, heute)).est!.issues).toEqual(fehlerMitGrund);
  });

  it("vor dem Wechsel zur Bilanz wird sie gemeldet", async () => {
    await reset();
    await anlage("Kaputt", null);
    const { einstiegHindernisse } = await import("../gewinnermittlung/pruefung.ts");
    const { db } = await import("../../db/index.ts");
    expect(await einstiegHindernisse(db, await stammdaten.loadCompany(), { year: 2027, kind: "wechsel" }, "2027-02-01")).toContainEqual(
      expect.stringContaining(grund),
    );
  });

  it("vor dem Wechsel zur Bilanz auch aus früheren Jahren, die sich noch buchen lassen", async () => {
    await reset();
    // Zählt nur 2025: danach ausgeschieden
    await anlage("Kaputt", null, "2025-03-01", "2025-05-01");
    const { einstiegHindernisse } = await import("../gewinnermittlung/pruefung.ts");
    const { db } = await import("../../db/index.ts");
    expect(await einstiegHindernisse(db, await stammdaten.loadCompany(), { year: 2027, kind: "wechsel" }, "2027-02-01")).toContainEqual(
      expect.stringContaining(grund),
    );
  });

  it("die Sperre der Firmendaten und der Abgleich nennen sie", async () => {
    await reset();
    await anlage("Kaputt", null);
    const { settingsLocks } = await import("../auswertungen/settings-guard.ts");
    const { euerAbgleich } = await import("../auswertungen/abgleich.ts");
    expect((await settingsLocks("2027-01-04")).kontenrahmen).toContain(grund);
    expect((await euerAbgleich(2026)).hinweise).toContainEqual(expect.stringContaining(grund));
  });

  it("der Planfehler zählt ab dem ersten Tag in Haben", async () => {
    await reset();
    await sql`insert into assets (name, kind, method, account, acquisition_date, cost, opening_date, opening_book_value)
      values ('Kaputt', 'sonstiges', 'linear', '0490', '2022-01-01', 120000, '2026-01-01', 48000)`;
    expect((await assets.listAssets(2025))[0]!.afaPlanFehler).toBeNull();
    expect((await assets.listAssets(2026))[0]!.afaPlanFehler).toBe("Nutzungsdauer fehlt");
  });

  it("ein Abgang vor der Anschaffung wird auch in den Folgejahren gemeldet", async () => {
    await reset();
    await anlage("Vertippt", 60, "2026-03-01", "2025-03-01");
    expect((await assets.listAssets(2026))[0]!.afaPlanFehler).toContain("Abgang liegt vor");
  });
});

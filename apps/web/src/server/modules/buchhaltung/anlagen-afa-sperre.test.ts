import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * Offene AfA früherer und gesperrter Jahre (#3922): GWG und Sammelposten ohne Vorsteuerabzug hatten bisher keinen Plan, auch in
 * inzwischen abgeschlossenen Jahren. Was sich noch buchen lässt, hält auf; was nicht mehr geht, sperrt nichts, wird aber genannt.
 */

/** Jede Abfrage der App, solange `abfragen` eine Liste ist */
const mitschrift = vi.hoisted(() => ({ abfragen: null as string[] | null }));
vi.mock("postgres", async (importOriginal) => {
  const { default: original } = await importOriginal<typeof import("postgres")>();
  const verbinden = (url: string, optionen: postgres.Options<Record<string, postgres.PostgresType>>) =>
    original(url, { ...optionen, debug: (_, abfrage) => mitschrift.abfragen?.push(abfrage) });
  return { default: Object.assign(verbinden, original) };
});

describe.skipIf(!testDatabaseUrl)("Offene AfA früherer und gesperrter Jahre (Postgres)", () => {
  let assets: typeof import("./assets.ts");
  let auswertung: typeof import("./assets-auswertung.ts");
  let abschluss: typeof import("../jahresabschluss/abschluss.ts");
  let pruefung: typeof import("../gewinnermittlung/pruefung.ts");
  let stammdaten: typeof import("../stammdaten/index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  const heute = "2026-12-31";

  beforeAll(async () => {
    sql = await setupTestDb();
    assets = await import("./assets.ts");
    auswertung = await import("./assets-auswertung.ts");
    abschluss = await import("../jahresabschluss/abschluss.ts");
    pruefung = await import("../gewinnermittlung/pruefung.ts");
    stammdaten = await import("../stammdaten/index.ts");
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
  });

  async function reset(rechtsform: "einzelunternehmen" | "gmbh" | "ug" = "einzelunternehmen", kleinunternehmer = false) {
    await leeren(
      sql,
    )`truncate audit_log, audit_chain, kleinunternehmer_changes, accounting_transitions, year_closings, asset_depreciations, assets, leased_vehicle_years, leased_vehicles, journal_lines, journal_entries, betriebe, company cascade`;
    await sql`insert into company (id, name, versteuerung, kontenrahmen, bundesland, rechtsform, kleinunternehmer)
      values (1, 'Testfirma', 'ist', 'SKR03', 'BY', ${rechtsform}, ${kleinunternehmer})`;
  }

  /** Sammelposten 900 €, je Jahr 180 € */
  const pool = (tag: string) =>
    sql`insert into assets (name, kind, method, account, acquisition_date, cost) values ('Pool', 'sonstiges', 'sammelposten', '0485', ${tag}, 90000)`;
  /** Monitor 756 € netto, 899,64 € brutto, vor #3922 ohne AfA geblieben */
  const altesGwg = (tag: string) =>
    sql`insert into assets (name, kind, method, account, acquisition_date, cost) values ('Monitor', 'sonstiges', 'gwg', '0480', ${tag}, 89964)`;
  const linear = (name: string, months: number | null) =>
    sql`insert into assets (name, kind, method, account, acquisition_date, cost, useful_life_months)
      values (${name}, 'sonstiges', 'linear', '0490', '2026-03-01', 120000, ${months})`;
  /** Vor Haben angeschafft, erster Tag in Haben 01.01.2025, Eröffnung noch nicht gebucht */
  const uebernommen = (name: string, bookValue: number, acquisitionDate = "2022-01-01", kind = "sonstiges", privateUse: object | null = null) =>
    sql`insert into assets (name, kind, method, account, acquisition_date, cost, useful_life_months, opening_date, opening_book_value, private_use)
      values (${name}, ${kind}, 'linear', '0490', ${acquisitionDate}, 120000, ${bookValue === 0 ? 36 : 60},
        ${acquisitionDate > "2025-01-01" ? acquisitionDate : "2025-01-01"}, ${bookValue}, ${privateUse && JSON.stringify(privateUse)}::text::jsonb)`;
  const schliessen = (year: number) => sql`insert into year_closings (year) values (${year})`;

  async function eroeffnung(date: string, ausStapel: boolean) {
    const [file] = ausStapel
      ? await sql<{ id: string }[]>`insert into archive_files (kind, year, filename, sha256, mime_type, size)
          values ('datev', 2025, 'Buchungsstapel.csv', ${crypto.randomUUID()}, 'text/csv', 1) returning id`
      : [];
    const { openBooks, post } = await import("./ledger.ts");
    const { withActor } = await import("../../db/actor.ts");
    await withActor(actor, async (tx) =>
      post(tx, await openBooks(tx), {
        date,
        description: "Eröffnung",
        sourceType: "eroeffnung",
        sourceId: file?.id ?? crypto.randomUUID(),
        lines: [
          { account: "0490", debit: 36_000, credit: 0, taxCode: null },
          { account: "9000", debit: 0, credit: 36_000, taxCode: null },
        ],
      }),
    );
  }

  async function wechsel(year: number) {
    // Die Datenbank nimmt den Bilanzstart nur zusammen mit der Gewinnermittlung an
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', 'test:Wechsel', true)`;
      await tx`insert into accounting_transitions (year, kind, balances, corrections) values (${year}, 'wechsel', '[]', '[]')`;
      await tx`update company set bilanz_ab_jahr = ${year}, bilanz_einstieg = 'wechsel'`;
    });
  }

  const zuerst = (name: string) => `Zuerst die AfA früherer Jahre buchen: ${name} (2025).`;

  /* Je Fall: AfA 2026 ist genau dann buchbar, wenn bookDepreciation durchgeht; sonst nennt es den Grund */
  it.each<[string, () => Promise<unknown>, string | null]>([
    ["gesunde Anlage", () => linear("Gesund", 60), null],
    ["nicht berechenbarer Plan daneben", async () => [await linear("Gesund", 60), await linear("Kaputt", null)], "Nutzungsdauer fehlt"],
    ["das Jahr ist abgeschlossen", async () => [await altesGwg("2026-03-01"), await schliessen(2026)], "abgeschlossen"],
    ["offenes früheres Jahr", () => pool("2025-03-01"), zuerst("Pool")],
    ["abgeschlossenes Kaufjahr", async () => [await pool("2025-03-01"), await schliessen(2025)], null],
    [
      "nach dem Wechsel zur Bilanz, Jahre vor der Eröffnung",
      // 2025 ist durch den Wechsel abgeschlossen, 2024 liegt vor dem ersten Bilanztag
      async () => [await pool("2024-03-01"), await schliessen(2025), await wechsel(2026)],
      null,
    ],
    ["ausstehende Eröffnung in abgeschlossenem Jahr", async () => [await uebernommen("Falsch", 48_000), await schliessen(2025)], zuerst("Falsch")],
    [
      "ohne Restbuchwert nichts zu eröffnen, nur Privatnutzung offen",
      async () => [
        await uebernommen("Wagen", 0, "2022-01-01", "kfz", { listPrice: 4_000_000, drive: "verbrenner", rate: 100, vat: true }),
        await schliessen(2025),
      ],
      null,
    ],
    ["die Stapel-Eröffnung enthält die Anlage", async () => [await uebernommen("Stapel", 48_000), await eroeffnung("2026-01-01", true)], null],
    ["eine Eröffnung von Hand enthält sie nicht", async () => [await uebernommen("Hand", 48_000), await eroeffnung("2026-01-01", false)], zuerst("Hand")],
    [
      "eine Stapel-Eröffnung vor der Anschaffung enthält sie nicht",
      async () => [await uebernommen("Danach", 120_000, "2025-03-01"), await eroeffnung("2025-01-01", true), await schliessen(2025)],
      zuerst("Danach"),
    ],
    [
      "mit gebuchter Eröffnung sperrt das abgeschlossene Jahr nicht",
      async () => {
        await sql`insert into assets (name, kind, method, account, acquisition_date, cost, useful_life_months, opening_date, opening_book_value)
          values ('Maschine', 'sonstiges', 'linear', '0490', '2022-01-01', 120000, 72, '2024-01-01', 80000)`;
        await assets.bookDepreciation(actor, 2024, heute);
        await schliessen(2025);
      },
      null,
    ],
  ])("buchbar wie bookDepreciation: %s", async (_name, anlegen, grund) => {
    await reset();
    await anlegen();
    expect((await auswertung.afaBuchenStand(2026, heute)).buchbar).toBe(grund === null);
    const buchen = assets.bookDepreciation(actor, 2026, heute);
    if (grund === null) await expect(buchen).resolves.toEqual({ booked: 1, vehicles: 0 });
    else await expect(buchen).rejects.toThrow(grund);
  });

  it("die offene AfA eines abgeschlossenen Jahres bleibt in der Liste sichtbar, ist aber keine Aufgabe und sperrt die Einstellungen nicht", async () => {
    await reset("ug", true);
    await altesGwg("2026-03-01");
    await schliessen(2026);
    expect((await assets.listAssets(2026))[0]).toMatchObject({ pending: true, year: { depreciation: 89_964 } });
    expect(await auswertung.pendingDepreciation("2027-02-01")).toEqual([]);
    const { settingsLocks } = await import("../auswertungen/settings-guard.ts");
    expect((await settingsLocks("2027-01-04")).versteuerung).toBeNull();
  });

  const hindernisse = async () => {
    const { db } = await import("../../db/index.ts");
    const alle = await pruefung.einstiegHindernisse(db, await stammdaten.loadCompany(), { year: 2027, kind: "wechsel" }, "2027-02-01");
    return alle.filter((h) => h.includes("AfA"));
  };

  it("vor dem Wechsel zur Bilanz hält jedes noch buchbare frühere Jahr auf und wird genannt", async () => {
    await reset();
    await altesGwg("2024-03-01");
    expect(await hindernisse()).toEqual(["Für 2024 ist die AfA bzw. Privatnutzung noch nicht gebucht."]);
    await schliessen(2024);
    expect(await hindernisse()).toEqual([]);
  });

  it("vor dem Wechsel zur Bilanz hält ein abgeschlossenes Vorjahr nicht auf", async () => {
    await reset();
    await altesGwg("2026-03-01");
    await schliessen(2026);
    expect(await hindernisse()).toEqual([]);
  });

  it("vor dem Wechsel zur Bilanz hält ein Fahrzeug im offenen Jahr auf, im gesperrten nicht", async () => {
    await reset();
    await sql`insert into leased_vehicles (name, list_price, drive, rate, vat, lease_start, lease_end)
      values ('Leasing', 4000000, 'verbrenner', 100, true, '2025-03-01', '2025-12-31')`;
    const privatnutzung = async () => (await hindernisse()).filter((h) => h.includes("Privatnutzung"));
    expect(await privatnutzung()).toEqual(["Für 2025 ist die AfA bzw. Privatnutzung noch nicht gebucht."]);
    await schliessen(2025);
    expect(await privatnutzung()).toEqual([]);
  });

  const hinweis = (anlagen: string) => ({
    tone: "hinweis",
    text: `AfA bzw. Privatnutzung früherer Jahre ist nicht gebucht und lässt sich nicht mehr buchen: ${anlagen}. Prüfe mit der Steuerberatung, ob das Anlagekonto deshalb zu hoch ist.`,
  });

  it("der Jahresabschluss weist auf nie gebuchte AfA gesperrter Jahre hin und lässt sich abschließen", async () => {
    await reset("gmbh");
    await altesGwg("2025-03-01");
    // Solange sich 2025 buchen lässt, gehört es nicht in den Hinweis
    expect(await auswertung.afaNichtMehrBuchbar(2026)).toEqual([]);
    await schliessen(2025);
    expect(await abschluss.jahresabschluss(2026, "2027-02-01")).toMatchObject({ issues: [hinweis("Monitor (2025)")] });
    await abschluss.closeYear(actor, 2026, "2027-02-01");
  });

  it("der Hinweis nennt auch ein Jahr, in dem nur die Privatnutzung offen ist", async () => {
    await reset("gmbh");
    // Voll abgeschrieben, weiter privat genutzt
    await uebernommen("Wagen", 0, "2022-01-01", "kfz", { listPrice: 4_000_000, drive: "verbrenner", rate: 100, vat: true });
    await schliessen(2025);
    expect(await abschluss.jahresabschluss(2026, "2027-02-01")).toMatchObject({ issues: expect.arrayContaining([hinweis("Wagen (2025)")]) });
  });

  it("die Sperre der Firmendaten nennt einen Planfehler nicht mehr, wenn das Vorjahr abgeschlossen ist", async () => {
    await reset("ug");
    await linear("Kaputt", null);
    const { settingsLocks } = await import("../auswertungen/settings-guard.ts");
    expect((await settingsLocks("2027-01-04")).versteuerung).toContain("Kaputt");
    await schliessen(2026);
    expect((await settingsLocks("2027-01-04")).versteuerung).toBeNull();
  });

  it("kein Hinweis für Jahre, die in der Eröffnung aus dem Stapel stehen", async () => {
    await reset("gmbh");
    await uebernommen("Stapel", 48_000);
    await eroeffnung("2026-01-01", true);
    await assets.bookDepreciation(actor, 2026, heute);
    expect(JSON.stringify(await abschluss.jahresabschluss(2026, "2027-02-01"))).not.toContain("nicht mehr buchen");
  });

  const gezaehlt = async (tun: () => Promise<unknown>) => {
    mitschrift.abfragen = [];
    try {
      await tun();
      return mitschrift.abfragen.length;
    } finally {
      mitschrift.abfragen = null;
    }
  };

  it("die Zahl der Abfragen wächst nicht mit Anlagen mal gesperrten Jahren", async () => {
    const seite = async (anzahl: number) => {
      await reset("gmbh");
      await sql`insert into assets (name, kind, method, account, acquisition_date, cost, useful_life_months)
        select 'A' || g, 'sonstiges', 'linear', '0490', '2023-01-01', 1200000, 120 from generate_series(1, ${anzahl}::int) g`;
      for (const year of [2023, 2024, 2025]) await schliessen(year);
      return gezaehlt(() => auswertung.afaBuchenStand(2026, heute));
    };
    expect(await seite(20)).toBe(await seite(2));
  });

  it("die CSV-Vorschau lädt die Stammdaten zur Grenze einmal", async () => {
    const csv = await import("../datenimport/csv-import.ts");
    const optionen = csv.csvImportOptionsSchema.parse({ kind: "anlagen", stichtag: "2026-01-01" });
    const vorschau = async (zeilen: number) => {
      await reset("einzelunternehmen", true);
      const datei = [
        "Bezeichnung;Abschreibung;Anschaffungsdatum;Anschaffungskosten;Restbuchwert",
        ...Array.from({ length: zeilen }, (_, i) => `Teil ${i};GWG;01.03.2025;900,00;0,00`),
      ].join("\n");
      return gezaehlt(() => csv.previewCsvImport(new TextEncoder().encode(datei), optionen));
    };
    expect(await vorschau(20)).toBe(await vorschau(2));
  });
});

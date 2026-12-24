import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/*
 * GWG und Sammelposten ohne Vorsteuerabzug (#3922): Die nicht abziehbare Vorsteuer gehört zu den Anschaffungskosten (§ 9b
 * Abs. 1 EStG), für die Grenzen (§ 6 Abs. 2 und 2a EStG) zählt aber der Nettobetrag (R 9b Abs. 2 EStR). Die Grenze prüft
 * Haben beim Entstehen der Anlage, der Abschreibungsplan rechnet mit den Bruttokosten.
 */

describe.skipIf(!testDatabaseUrl)("GWG und Sammelposten ohne Vorsteuerabzug (Postgres)", () => {
  let documents: typeof import("../belege/documents.ts");
  let assets: typeof import("./assets.ts");
  let auswertung: typeof import("./assets-auswertung.ts");
  let iab: typeof import("./iab.ts");
  let reports: typeof import("../auswertungen/reports.ts");
  let abgleich: typeof import("../auswertungen/abgleich.ts");
  let betriebeEuer: typeof import("../auswertungen/betriebe-euer.ts");
  let csv: typeof import("../datenimport/csv-import.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let lauf = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("../belege/documents.ts");
    assets = await import("./assets.ts");
    auswertung = await import("./assets-auswertung.ts");
    iab = await import("./iab.ts");
    reports = await import("../auswertungen/reports.ts");
    abgleich = await import("../auswertungen/abgleich.ts");
    betriebeEuer = await import("../auswertungen/betriebe-euer.ts");
    csv = await import("../datenimport/csv-import.ts");
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
  });

  interface Firma {
    kleinunternehmer?: boolean;
    kontenrahmen?: "SKR03" | "SKR04";
    versteuerung?: "ist" | "soll";
    rechtsform?: "einzelunternehmen" | "gmbh";
    mehrereBetriebe?: boolean;
  }

  // Mit Protokoll und Verlauf: sonst gälte für den Anschaffungstag der Kleinunternehmer-Status des vorigen Tests
  async function reset({
    kleinunternehmer = true,
    kontenrahmen = "SKR03",
    versteuerung = "ist",
    rechtsform = "einzelunternehmen",
    mehrereBetriebe = false,
  }: Firma = {}) {
    await leeren(
      sql,
    )`truncate audit_log, audit_chain, kleinunternehmer_changes, accounting_transitions, year_closings, asset_depreciations, assets, iab_zuordnungen, iab_abzuege, allocations,
      bank_transactions, bank_imports, bank_accounts, cash_entries, journal_lines, journal_entries, document_amounts, document_splits, documents,
      cost_centers, betriebe, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen,
        kleinunternehmer, rechtsform, mehrere_betriebe)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010', 'DE123456789', 'BY',
        'DE89370400440532013000', ${versteuerung}, ${kontenrahmen}, ${kleinunternehmer}, ${rechtsform}, ${mehrereBetriebe})`;
  }

  /** Privat bezahlter Beleg der Kategorie Anlagegut mit 19 % Umsatzsteuer, noch nicht gebucht */
  async function entwurf(method: "gwg" | "sammelposten", net: number, kost1Id: string | null = null) {
    lauf++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, lauf % 256, Math.floor(lauf / 256), 39]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `a${lauf}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Händler",
        supplierUstId: "",
        invoiceNumber: `A${lauf}`,
        documentDate: "2026-11-04",
        dueDate: null,
        category: "anlage",
        payment: "privat",
        note: "",
        privateShare: 0,
        reverseCharge: null,
        kost1Id,
        amounts: [{ taxRate: 1900, net, tax: Math.round(net * 0.19) }],
        asset: { name: "Monitor", kind: "sonstiges", method, usefulLifeMonths: null },
      } as never),
    );
    return id;
  }

  async function gebucht(method: "gwg" | "sammelposten", net: number, kost1Id: string | null = null) {
    await documents.bookDocument(actor, await entwurf(method, net, kost1Id));
    const [anlage] = (await assets.listAssets(2026)).filter((a) => a.kost1Id === kost1Id);
    return anlage!;
  }

  const ausgabe = async (year: number, key: string) => (await reports.euerForYear(year)).ausgaben.find((l) => l.key === key)?.amount ?? 0;

  /** „Anlage übernehmen“ am Anschaffungstag mit vollen Kosten */
  const uebernahme = (method: "gwg" | "sammelposten", cost: number, kost1Id: string | null = null) => ({
    name: "Monitor",
    kind: "sonstiges" as const,
    method,
    acquisitionDate: "2026-03-01",
    cost,
    usefulLifeMonths: null,
    openingDate: "2026-03-01",
    openingBookValue: cost,
    kost1Id,
    disposalDate: null,
    note: "",
  });

  const datei = (method: string, kosten: string) =>
    new TextEncoder().encode(
      `Bezeichnung;Abschreibung;Anschaffungsdatum;Anschaffungskosten;Restbuchwert\nMonitor;${method};01.03.2025;${kosten};${method === "GWG" ? "0,00" : kosten}\n`,
    );
  const csvOptionen = () => csv.csvImportOptionsSchema.parse({ kind: "anlagen", stichtag: "2026-01-01" });

  for (const kontenrahmen of ["SKR03", "SKR04"] as const)
    for (const versteuerung of ["ist", "soll"] as const)
      it(`GWG 756 € netto als Kleinunternehmer: 899,64 € in der EÜR (${kontenrahmen}, ${versteuerung})`, async () => {
        await reset({ kontenrahmen, versteuerung });
        // 756,00 € + 19 % = 143,64 €; ohne Abzug Anschaffungskosten 899,64 € (§ 9b Abs. 1), netto unter 800 € (§ 6 Abs. 2)
        await gebucht("gwg", 75_600);
        expect(await ausgabe(2026, "gwg")).toBe(89_964);
        expect(await auswertung.pendingDepreciation("2027-02-01")).toEqual([{ year: 2026, count: 1, vehicles: 0 }]);
        await assets.bookDepreciation(actor, 2026, "2026-12-31");
        expect(await ausgabe(2026, "gwg")).toBe(89_964);
        expect(abgleich.abweichungen((await abgleich.euerAbgleich(2026)).zeilen)).toEqual([]);
      }, 60_000);

  it("Sammelposten 900 € netto: fünf Fünftel zu 214,20 €, zusammen 1.071 €", async () => {
    await reset();
    // 900 € + 19 % = 1.071 € Anschaffungskosten, netto in den Grenzen (§ 6 Abs. 2a); je Jahr ein Fünftel = 214,20 €
    await gebucht("sammelposten", 90_000);
    for (const year of [2026, 2027, 2028, 2029, 2030]) {
      expect(await ausgabe(year, "sammelposten")).toBe(21_420);
      expect(await assets.bookDepreciation(actor, year, `${year}-12-31`)).toEqual({ booked: 1, vehicles: 0 });
    }
    expect(await ausgabe(2031, "sammelposten")).toBe(0);
    const [summe] = await sql`select sum(depreciation)::int as s from asset_depreciations`;
    expect(summe!.s).toBe(107_100);
  }, 60_000);

  // 756 € netto bzw. 900 € netto, ohne Abzug 899,64 € bzw. 1.071 €; der Sammelposten läuft nach dem Abgang weiter: 1.071 € / 5 = 214,20 €
  it.each([
    ["gwg", 75_600, false, 0],
    ["gwg", 75_600, true, 0],
    ["sammelposten", 90_000, false, 21_420],
    ["sammelposten", 90_000, true, 21_420],
  ] as const)("Umbenennen und Abgang aus dem Beleg: %s, %d, schon gebucht: %s", async (method, net, gebuchtVorher, imFolgejahr) => {
    await reset();
    const anlage = await gebucht(method, net);
    if (gebuchtVorher) await assets.bookDepreciation(actor, 2026, "2026-12-31");
    await expect(assets.updateAsset(actor, anlage.id, { name: "Bildschirm", disposalDate: "2027-03-01" })).resolves.toMatchObject({
      name: "Bildschirm",
      disposalDate: "2027-03-01",
    });
    expect(await ausgabe(2027, method)).toBe(imFolgejahr);
  });

  it.each([true, false])("lehnt über der Netto-Grenze ab, mit Beleg und ohne (Kleinunternehmer: %s)", async (kleinunternehmer) => {
    await reset({ kleinunternehmer });
    // 800,01 € bzw. 1.000,01 € netto liegen je einen Cent über § 6 Abs. 2 bzw. 2a; brutto 952,01 € und 1.190,01 €
    await expect(documents.bookDocument(actor, await entwurf("gwg", 80_001))).rejects.toThrow("Als GWG nur bis 800 € netto");
    await expect(documents.bookDocument(actor, await entwurf("sammelposten", 100_001))).rejects.toThrow("Sammelposten nur von 250,01 €");
    await expect(assets.createAsset(actor, uebernahme("gwg", 95_201))).rejects.toThrow("Als GWG nur bis 800 € netto");
    await expect(assets.createAsset(actor, uebernahme("sammelposten", 119_001))).rejects.toThrow("Sammelposten nur von 250,01 €");
    const vorschau = await csv.previewCsvImport(datei("Sammelposten", "1.190,01"), csvOptionen());
    expect(vorschau.rows[0]).toMatchObject({ status: "fehler", message: expect.stringContaining("Sammelposten nur von 250,01 €") });
  });

  it("ohne Vorsteuerabzug und ohne Beleg: 1.071 € brutto als Sammelposten, per Formular und CSV", async () => {
    await reset();
    // 1.071 € / 1,19 = 900 € netto
    const anlage = await assets.createAsset(actor, uebernahme("sammelposten", 107_100));
    await expect(assets.updateAsset(actor, anlage.id, { name: "Bildschirm" })).resolves.toMatchObject({ cost: 107_100 });
    await expect(assets.updateAsset(actor, anlage.id, { name: "Bildschirm", cost: 119_001 })).rejects.toThrow("Sammelposten nur");
    const vorschau = await csv.previewCsvImport(datei("Sammelposten", "1.071,00"), csvOptionen());
    expect(vorschau.rows[0]).toMatchObject({ status: "neu" });
    expect(await csv.runCsvImport(actor, datei("Sammelposten", "1.071,00"), csvOptionen())).toMatchObject({ created: 1 });
  });

  it("mit Vorsteuerabzug bleibt 1.071 € ohne Beleg abgelehnt", async () => {
    await reset({ kleinunternehmer: false });
    await expect(assets.createAsset(actor, uebernahme("sammelposten", 107_100))).rejects.toThrow("Sammelposten nur von 250,01 €");
    const vorschau = await csv.previewCsvImport(datei("Sammelposten", "1.071,00"), csvOptionen());
    expect(vorschau.rows[0]).toMatchObject({ status: "fehler" });
  });

  it("je Betrieb: ohne Vorsteuerabzug (Lehre) brutto, daneben Photovoltaik mit Abzug netto", async () => {
    await reset({ kleinunternehmer: false, mehrereBetriebe: true });
    const betrieb = async (name: string, isFallback: boolean, ohne: boolean | null) =>
      (
        await sql<{ id: string }[]>`insert into betriebe (name, einkunftsart, is_fallback, ohne_vorsteuerabzug, created_by)
          values (${name}, 'selbstaendig', ${isFallback}, ${ohne}, 'test') returning id`
      )[0]!.id;
    const pv = await betrieb("Photovoltaik", true, null);
    const lehre = await betrieb("Lehre", false, true);
    const kost = async (code: string, betriebId: string) =>
      (
        await sql<{ id: string }[]>`insert into cost_centers (dimension, code, name, betrieb_id, created_by)
          values ('kost1', ${code}, ${code}, ${betriebId}, 'test') returning id`
      )[0]!.id;
    const kostPv = await kost("KPV", pv);
    const kostLehre = await kost("KLEHRE", lehre);
    await gebucht("gwg", 75_600, kostPv);
    await gebucht("gwg", 75_600, kostLehre);
    const je = (await betriebeEuer.euerJeBetrieb(2026))!.je;
    const gwg = (id: string) => je.get(id)!.euer.ausgaben.find((l) => l.key === "gwg")?.amount;
    expect(gwg(pv)).toBe(75_600);
    expect(gwg(lehre)).toBe(89_964);
    // Ohne Beleg entscheidet der Betrieb der KOST1, ohne KOST1 der Rückfall-Betrieb
    await expect(assets.createAsset(actor, uebernahme("sammelposten", 107_100, kostLehre))).resolves.toMatchObject({ cost: 107_100 });
    await expect(assets.createAsset(actor, uebernahme("sammelposten", 107_100, kostPv))).rejects.toThrow("Sammelposten nur");
    await expect(assets.createAsset(actor, uebernahme("sammelposten", 107_100))).rejects.toThrow("Sammelposten nur");
  }, 60_000);

  it("Altbestand mit Bruttokosten über der Grenze steht wieder als offene AfA da", async () => {
    await reset();
    await sql`insert into assets (name, kind, method, account, acquisition_date, cost) values ('Alt', 'sonstiges', 'gwg', '0480', '2026-03-01', 89964)`;
    const [alt] = await assets.listAssets(2026);
    expect(alt).toMatchObject({ pending: true, year: { depreciation: 89_964, closing: 0 } });
  });

  async function zuordnen(assetId: string, herabsetzung: number) {
    const abzug = await iab.iabErfassen(actor, { jahr: 2025, betrag: 100_000, art: "altbestand" });
    return iab.iabZuordnen(actor, assetId, { iabId: abzug.id, hinzurechnung: herabsetzung, herabsetzung, nutzungBestaetigt: true });
  }
  const beimKauf = async (cost: number) =>
    (
      await sql<{ id: string }[]>`insert into assets (name, kind, method, account, acquisition_date, cost)
        values ('Neu', 'sonstiges', 'sammelposten', '0485', '2026-03-01', ${cost}) returning id`
    )[0]!.id;

  it.each([
    [false, 40_000, 20_000],
    [true, 47_600, 23_800],
  ] as const)("IAB: Sammelposten unter 250,01 € netto bleibt abgelehnt (Kleinunternehmer: %s)", async (kleinunternehmer, cost, herabsetzung) => {
    await reset({ kleinunternehmer });
    // § 7g Abs. 2 Satz 3: Die Herabsetzung mindert auch die Kosten im Sinne des § 6 Abs. 2a. Netto danach 200 €
    await expect(zuordnen(await beimKauf(cost), herabsetzung)).rejects.toThrow("Sammelposten nur von 250,01 €");
  });

  it("IAB ohne Vorsteuerabzug: Sammelposten 1.000 € netto (1.190 €) lässt sich zuordnen", async () => {
    await reset();
    // Nach 100 € Herabsetzung 1.090 € brutto = 915,97 € netto
    await expect(zuordnen(await beimKauf(119_000), 10_000)).resolves.toMatchObject({ herabsetzung: 10_000 });
  });

  it("IAB mit Beleg: die Untergrenze zählt das Netto des Belegs", async () => {
    await reset();
    // 400 € netto, 476 € brutto; nach 200 € Herabsetzung 276 € brutto = 400 € × 276 / 476 = 231,93 € netto
    const anlage = await gebucht("sammelposten", 40_000);
    await expect(zuordnen(anlage.id, 20_000)).rejects.toThrow("Sammelposten nur von 250,01 €");
  });

  it("IAB mit zwei Anlagen an einem Beleg: es zählt das Netto der Anlage, nicht des Belegs", async () => {
    await reset();
    const position = (net: number, assetNumber: number) => ({ category: "anlage", taxRate: 1900, net, assetNumber });
    const alle = await belegMit({
      asset: { name: "Automat", kind: "sonstiges", method: "linear", usefulLifeMonths: 60 },
      furtherAssets: [pool],
      positions: [position(500_000, 1), position(90_000, 2)],
    });
    // 900 € netto, 1.071 € brutto; nach 100 € Herabsetzung 900 € × 971 / 1.071 = 815,97 € netto. Mit dem Netto des Belegs wären es 5.347 €
    await expect(zuordnen(alle.find((x) => x.name === "Pool")!.id, 10_000)).resolves.toMatchObject({ herabsetzung: 10_000 });
  });

  /** Bis Ende 2025 Kleinunternehmer, seit 2026 Regelbesteuerung */
  const regelbesteuertAb2026 = () =>
    sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', 'test:Wechsel', true)`;
      await tx`update company set kleinunternehmer = false, regelbesteuerung_ab = '2026-01-01'`;
    });

  it("nach dem Einschalten des Vorsteuerabzugs prüft nur eine Änderung an Methode, Kosten, Tag oder KOST1 die Grenze neu", async () => {
    await reset();
    const anlage = await assets.createAsset(actor, uebernahme("sammelposten", 107_100));
    await regelbesteuertAb2026();
    await expect(assets.updateAsset(actor, anlage.id, { name: "Regal groß", cost: 107_100 })).resolves.toMatchObject({ name: "Regal groß" });
    await expect(assets.updateAsset(actor, anlage.id, { name: "Regal", acquisitionDate: "2026-02-01" })).rejects.toThrow("Sammelposten nur");
  });

  it("eine geänderte Methode oder geänderte Kosten prüfen die Grenze neu", async () => {
    await reset();
    const linear = await assets.createAsset(actor, { ...uebernahme("gwg", 500_000), method: "linear", usefulLifeMonths: 60 });
    await expect(assets.updateAsset(actor, linear.id, { name: "Monitor", method: "gwg", usefulLifeMonths: null })).rejects.toThrow("800");
    const gwg = await assets.createAsset(actor, uebernahme("gwg", 70_000));
    await expect(assets.updateAsset(actor, gwg.id, { name: "Monitor", cost: 500_000, openingBookValue: 500_000 })).rejects.toThrow("800");
  });

  it("eine KOST1 in einen Betrieb mit Vorsteuerabzug prüft die Grenze neu", async () => {
    await reset({ kleinunternehmer: false, mehrereBetriebe: true });
    await sql`insert into betriebe (name, einkunftsart, is_fallback, ohne_vorsteuerabzug, created_by) values ('Lehre', 'selbstaendig', true, true, 'test')`;
    const [kost] = await sql<{ id: string }[]>`with pv as (insert into betriebe (name, einkunftsart, is_fallback, ohne_vorsteuerabzug, created_by)
      values ('PV', 'gewerbe', false, false, 'test') returning id)
      insert into cost_centers (dimension, code, name, betrieb_id, created_by) select 'kost1', 'KPV', 'PV', id, 'test' from pv returning id`;
    const anlage = await assets.createAsset(actor, uebernahme("sammelposten", 107_100));
    await expect(assets.updateAsset(actor, anlage.id, { name: "Monitor", kost1Id: kost!.id })).rejects.toThrow("Sammelposten nur");
  });

  it("Firma ohne Vorsteuerabzug (steuerfreie Umsätze) nimmt 1.071 € brutto ohne Beleg", async () => {
    await reset({ kleinunternehmer: false });
    await sql`update company set ohne_vorsteuerabzug = true`;
    await expect(assets.createAsset(actor, uebernahme("sammelposten", 107_100))).resolves.toMatchObject({ cost: 107_100 });
  });

  it("es zählt der Kleinunternehmer-Stand am Anschaffungstag, nicht der heutige", async () => {
    await reset();
    await regelbesteuertAb2026();
    const alt = { ...uebernahme("sammelposten", 107_100), acquisitionDate: "2025-03-01", openingDate: "2026-01-01", openingBookValue: 85_680 };
    await expect(assets.createAsset(actor, alt)).resolves.toMatchObject({ cost: 107_100 });
    await expect(assets.createAsset(actor, uebernahme("sammelposten", 107_100))).rejects.toThrow("Sammelposten nur");
  });

  it("ausgeschaltete Betriebe zählen nicht, es gilt der Vorsteuerabzug der Firma", async () => {
    await reset({ kleinunternehmer: false });
    await sql`insert into betriebe (name, einkunftsart, is_fallback, ohne_vorsteuerabzug, created_by) values ('Lehre', 'selbstaendig', true, true, 'test')`;
    await expect(assets.createAsset(actor, uebernahme("sammelposten", 107_100))).rejects.toThrow("Sammelposten nur");
  });

  it("Umbenennen nach dem Einschalten des Vorsteuerabzugs geht: aus dem Beleg und schon gebucht", async () => {
    await reset({ kleinunternehmer: false });
    await sql`update company set ohne_vorsteuerabzug = true`;
    const beleg = await gebucht("gwg", 75_600);
    const gebuchte = await assets.createAsset(actor, uebernahme("sammelposten", 107_100));
    await assets.bookDepreciation(actor, 2026, "2026-12-31");
    await sql`update company set ohne_vorsteuerabzug = false`;
    for (const { id } of [beleg, gebuchte]) await expect(assets.updateAsset(actor, id, { name: "Neu" })).resolves.toMatchObject({ name: "Neu" });
  });

  /** Bucht einen Beleg mit eigenen Angaben und gibt seine Anlagen zurück */
  async function belegMit(rest: Record<string, unknown>) {
    const id = await entwurf("sammelposten", 90_000);
    const { document } = (await documents.getDocument(id))!;
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Händler",
        supplierUstId: "",
        invoiceNumber: document.invoiceNumber,
        documentDate: "2026-11-04",
        dueDate: null,
        payment: "privat",
        note: "",
        privateShare: 0,
        reverseCharge: null,
        amounts: [],
        ...rest,
      } as never),
    );
    await documents.bookDocument(actor, id);
    return (await assets.listAssets(2026)).filter((a) => a.documentId === id);
  }
  const pool = { name: "Pool", kind: "sonstiges", method: "sammelposten", usefulLifeMonths: null };

  it("IAB an einer Anlage aus einer Abrechnung: es zählt das Netto der Abrechnung", async () => {
    await reset();
    const [anlage] = await belegMit({
      abrechnung: { aufwand: 119_000, zahlungen: [71_400], saldo: 47_600, kostensumme: 119_000, betrag: 47_600 },
      positions: [{ category: "anlage", taxRate: 1900, net: 100_000, description: "" }],
      asset: pool,
    });
    // Gebucht 400 € netto, 476 € brutto; nach 200 € Herabsetzung 276/476 von 400 € = 231,93 € netto
    expect(anlage!.cost).toBe(47_600);
    await expect(zuordnen(anlage!.id, 20_000)).rejects.toThrow("Sammelposten nur");
  });

  it("IAB an der ersten von zwei Anlagen, deren Position keine Nummer trägt", async () => {
    await reset();
    const alle = await belegMit({
      positions: [
        { category: "anlage", taxRate: 1900, net: 90_000, description: "" },
        { category: "anlage", taxRate: 1900, net: 500_000, description: "", assetNumber: 2 },
      ],
      asset: pool,
      furtherAssets: [{ name: "Automat", kind: "sonstiges", method: "linear", usefulLifeMonths: 60 }],
    });
    await expect(zuordnen(alle.find((a) => a.name === "Pool")!.id, 10_000)).resolves.toMatchObject({ herabsetzung: 10_000 });
  });
});

import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/*
 * § 13b als Leistungsempfänger im Monat, in dem die Steuer entsteht (#2137): EU-Leistung mit Ablauf des Monats der
 * Leistung (§ 13b Abs. 1 UStG), Drittland mit der Rechnung, spätestens mit Ablauf des Monats nach der Leistung (§ 13b
 * Abs. 2 Nr. 1, UStAE 13b.12 Abs. 1). Gebucht wird der Beleg zu diesem Tag; Journal (ab dem Stichjahr) und Nebenbuch
 * (davor) folgen ihm. Erfundener Fall: Cloud-Dienst für Oktober 2026, 1.000,00 € netto zu 19 %.
 */
describe.skipIf(!testDatabaseUrl)("§ 13b im Monat der Entstehung (#2137)", () => {
  let figures: typeof import("./vat-figures.ts");
  let abgleich: typeof import("../auswertungen/abgleich.ts");
  let documents: typeof import("../belege/documents.ts");
  let cancellation: typeof import("../belege/cancellation.ts");
  let sql: postgres.Sql;
  const actor = "entstehung-13b";
  let lauf = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    figures = await import("./vat-figures.ts");
    abgleich = await import("../auswertungen/abgleich.ts");
    documents = await import("../belege/documents.ts");
    cancellation = await import("../belege/cancellation.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  /** Ab `journalAb` rechnet die Voranmeldung aus dem Journal, davor aus den Nebenbüchern */
  async function firma(optionen: { kontenrahmen?: "SKR03" | "SKR04"; versteuerung?: "ist" | "soll"; journalAb?: number } = {}) {
    await leeren(sql)`truncate document_cancellations, vat_returns, vat_return_submissions, year_closings, write_offs, allocations,
      cash_entries, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries, document_amounts, document_splits,
      documents, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen, journal_ab)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY',
              ${optionen.versteuerung ?? "ist"}, ${optionen.kontenrahmen ?? "SKR03"}, ${optionen.journalAb ?? 2026})`;
  }

  async function beleg(input: {
    datum: string;
    rc: "eu" | "drittland" | "ig_erwerb";
    von?: string | null;
    bis?: string | null;
    vorsteuerAnteil?: number | null;
    privatanteil?: number;
    payment?: "bank" | "kasse" | "privat";
    netto?: number;
    buchen?: boolean;
  }) {
    lauf++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 94, lauf % 251, Math.floor(lauf / 251)]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `rc-${lauf}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: input.rc === "eu" ? "Beispiel Cloud Ltd." : "Example Hosting Inc.",
        supplierUstId: input.rc === "ig_erwerb" ? "ATU12345675" : "",
        invoiceNumber: `RC-${lauf}`,
        documentDate: input.datum,
        dueDate: null,
        serviceFrom: input.von === undefined ? "2026-10-01" : input.von,
        serviceTo: input.bis === undefined ? "2026-10-31" : input.bis,
        category: input.rc === "ig_erwerb" ? "wareneinkauf" : "software",
        privateShare: input.privatanteil ?? 0,
        payment: input.payment ?? "bank",
        note: "",
        reverseCharge: input.rc,
        vorsteuerAnteil: input.vorsteuerAnteil ?? null,
        currency: "EUR",
        exchangeRate: null,
        // Die Steuer nach § 13b rechnet Haben beim Speichern selbst aus Netto und Satz
        amounts: [{ taxRate: 1900, net: input.netto ?? 100_000, tax: 0 }],
      }),
    );
    if (input.buchen !== false) await documents.bookDocument(actor, id);
    return id;
  }

  const buchungstag = async (id: string) =>
    (await sql`select date::text as date from journal_entries where source_type = 'document' and source_id = ${id} and reverses_id is null`)[0]?.date as string;

  async function monat(year: number, month: number) {
    const f = await figures.computeVatFigures({ year, month });
    return { kz46: f.kz46, kz47: f.kz47, kz84: f.kz84, kz85: f.kz85, kz67: f.kz67, belege: f.reverseCharge.length };
  }
  const leer = { kz46: 0, kz47: 0, kz84: 0, kz85: 0, kz67: 0, belege: 0 };

  async function erwerb(year: number, month: number) {
    const f = await figures.computeVatFigures({ year, month });
    return { kz89: f.kz89, kz61: f.kz61, belege: f.igErwerb.length };
  }

  for (const kontenrahmen of ["SKR03", "SKR04"] as const) {
    for (const versteuerung of ["ist", "soll"] as const) {
      it(`${kontenrahmen}, ${versteuerung}: EU-Leistung im Oktober, Rechnung vom 03.11.: Kz 46/47 und 67 im Oktober`, async () => {
        await firma({ kontenrahmen, versteuerung });
        const id = await beleg({ datum: "2026-11-03", rc: "eu" });
        expect(await buchungstag(id)).toBe("2026-10-31");
        expect(await monat(2026, 10)).toEqual({ ...leer, kz46: 100_000, kz47: 19_000, kz67: 19_000, belege: 1 });
        expect(await monat(2026, 11)).toEqual(leer);
        // Journal und Erläuterung aus den Belegen stimmen im Oktober überein
        expect((await abgleich.vatAbgleich({ year: 2026, month: 10 })).zeilen.filter((z) => z.journal !== z.quelle)).toEqual([]);
        // Das Belegdatum bleibt das der Rechnung
        expect((await documents.getDocument(id))!.document.documentDate).toBe("2026-11-03");
      });

      it(`${kontenrahmen}, ${versteuerung}: Drittland, Leistung im Oktober, Rechnung im Januar: Kz 84/85 im November`, async () => {
        await firma({ kontenrahmen, versteuerung });
        const spaet = await beleg({ datum: "2027-01-15", rc: "drittland" });
        const puenktlich = await beleg({ datum: "2026-11-05", rc: "drittland" });
        expect([await buchungstag(spaet), await buchungstag(puenktlich)]).toEqual(["2026-11-30", "2026-11-05"]);
        expect(await monat(2026, 11)).toEqual({ ...leer, kz84: 200_000, kz85: 38_000, kz67: 38_000, belege: 2 });
        expect(await monat(2027, 1)).toEqual(leer);
      });
    }
  }

  for (const kontenrahmen of ["SKR03", "SKR04"] as const) {
    for (const versteuerung of ["ist", "soll"] as const) {
      it(`${kontenrahmen}, ${versteuerung}: Erwerb, Lieferung am 20.10., Rechnung im Januar: Kz 89 und 61 im November (#2139)`, async () => {
        await firma({ kontenrahmen, versteuerung });
        const spaet = await beleg({ datum: "2027-01-10", rc: "ig_erwerb", von: "2026-10-20", bis: null });
        const puenktlich = await beleg({ datum: "2026-11-05", rc: "ig_erwerb", von: "2026-10-20", bis: null });
        expect([await buchungstag(spaet), await buchungstag(puenktlich)]).toEqual(["2026-11-30", "2026-11-05"]);
        expect(await erwerb(2026, 11)).toEqual({ kz89: 200_000, kz61: 38_000, belege: 2 });
        expect(await erwerb(2026, 10)).toEqual({ kz89: 0, kz61: 0, belege: 0 });
        expect(await erwerb(2027, 1)).toEqual({ kz89: 0, kz61: 0, belege: 0 });
        expect((await abgleich.vatAbgleich({ year: 2026, month: 11 })).zeilen.filter((z) => z.journal !== z.quelle)).toEqual([]);
      });
    }
  }

  it("Erwerb ohne Lieferdatum: nach Belegdatum (#2139)", async () => {
    await firma();
    const id = await beleg({ datum: "2027-01-10", rc: "ig_erwerb", von: null, bis: null });
    expect(await buchungstag(id)).toBe("2027-01-10");
  });

  it("vor dem Stichjahr aus den Nebenbüchern: dieselbe Zuordnung", async () => {
    await firma({ journalAb: 2030 });
    await beleg({ datum: "2026-11-03", rc: "eu" });
    expect(await monat(2026, 10)).toEqual({ ...leer, kz46: 100_000, kz47: 19_000, kz67: 19_000, belege: 1 });
    expect(await monat(2026, 11)).toEqual(leer);
  });

  it("ohne Leistungszeitraum und mit Leistung nach dem Belegdatum: wie bisher nach Belegdatum", async () => {
    await firma();
    const ohne = await beleg({ datum: "2026-11-03", rc: "eu", von: null, bis: null });
    const vorab = await beleg({ datum: "2026-11-03", rc: "drittland", von: "2026-12-01", bis: "2027-11-30" });
    expect([await buchungstag(ohne), await buchungstag(vorab)]).toEqual(["2026-11-03", "2026-11-03"]);
  });

  it("anteiliger Vorsteuerabzug: geschuldete Steuer und abziehbarer Teil im selben Monat", async () => {
    await firma();
    await beleg({ datum: "2026-11-03", rc: "eu", vorsteuerAnteil: 5_000 });
    expect(await monat(2026, 10)).toEqual({ ...leer, kz46: 100_000, kz47: 19_000, kz67: 9_500, belege: 1 });
  });

  it("Privatanteil: volle Steuer und abziehbarer betrieblicher Teil im Monat der Leistung", async () => {
    await firma();
    const id = await beleg({ datum: "2026-11-03", rc: "eu", privatanteil: 30 });
    expect(await buchungstag(id)).toBe("2026-10-31");
    // 1.000,00 € netto, 190,00 € geschuldet, abziehbar 70 % = 133,00 € (docs/belege-ausland.md, § 15 Abs. 1 Satz 1 Nr. 4 UStG)
    expect(await monat(2026, 10)).toEqual({ ...leer, kz46: 100_000, kz47: 19_000, kz67: 13_300, belege: 1 });
    expect(await monat(2026, 11)).toEqual(leer);
    expect((await abgleich.vatAbgleich({ year: 2026, month: 10 })).zeilen.filter((z) => z.journal !== z.quelle)).toEqual([]);
  });

  it("bar oder privat bezahlt: Steuer im Monat der Leistung, die Zahlung bleibt beim Belegdatum (#2147)", async () => {
    await firma();
    const cash = await import("../bank/cash.ts");
    await cash.createCashEntry(actor, { kind: "einlage", date: "2026-10-01", amount: 200_000 }, "2026-10-01");
    const bar = await beleg({ datum: "2026-11-03", rc: "eu", payment: "kasse" });
    const privat = await beleg({ datum: "2026-11-03", rc: "eu", payment: "privat" });
    expect([await buchungstag(bar), await buchungstag(privat)]).toEqual(["2026-10-31", "2026-10-31"]);
    expect((await sql`select date::text as date from cash_entries where document_id = ${bar}`)[0]?.date).toBe("2026-11-03");
    expect(await monat(2026, 10)).toMatchObject({ kz46: 200_000, kz47: 38_000 });
    expect(await monat(2026, 11)).toEqual(leer);
  });

  it("Gutschrift: beim Belegdatum, sie berichtigt im Zeitraum der Änderung (§ 17 Abs. 1 UStG)", async () => {
    await firma();
    const id = await beleg({ datum: "2026-11-03", rc: "eu", netto: -20_000 });
    expect(await buchungstag(id)).toBe("2026-11-03");
  });

  it("Storno vor der Meldung nimmt die Buchung im Oktober zurück; Neu erfassen bucht wieder dorthin", async () => {
    await firma();
    const id = await beleg({ datum: "2026-11-03", rc: "eu" });
    await cancellation.cancelDocument(actor, id, {}, "2026-11-20");
    expect(await monat(2026, 10)).toMatchObject({ kz46: 0, kz47: 0, kz67: 0 });
    const neu = await cancellation.reenterDocument(actor, id);
    await documents.bookDocument(actor, neu);
    expect(await buchungstag(neu)).toBe("2026-10-31");
    expect(await monat(2026, 10)).toMatchObject({ kz46: 100_000, kz47: 19_000, kz67: 19_000 });
  });

  it("abgeschlossenes Jahr der Entstehung: gebucht wird mit dem Belegdatum", async () => {
    await firma();
    await sql`insert into year_closings (year) values (2026)`;
    const id = await beleg({ datum: "2027-01-10", rc: "eu", von: "2026-12-01", bis: "2026-12-31" });
    expect(await buchungstag(id)).toBe("2027-01-10");
  });
});

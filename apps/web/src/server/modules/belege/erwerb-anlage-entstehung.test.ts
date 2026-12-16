import { ebilanzPruefen } from "@haben/elster";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "./test-kontierung.ts";

/*
 * Anlage als innergemeinschaftlicher Erwerb, Lieferung am 20.11.2026, Rechnung vom 10.01.2027, über die Bank (#2139,
 * gefunden im TDD-Review von #2146): Die Buchung steht im Monat der Entstehung (31.12.2026), die Anlage muss mit ihr im
 * Anlagenverzeichnis stehen, sonst laufen Anlagenkonto und Anlagenspiegel 2026 auseinander.
 */
describe.skipIf(!testDatabaseUrl)("Erwerb einer Anlage mit später Rechnung (#2139, Postgres)", () => {
  let sql: postgres.Sql;
  let documents: typeof import("./documents.ts");
  let ebilanz: typeof import("../jahreserklaerung/ebilanz.ts");
  let stammdaten: typeof import("../stammdaten/index.ts");
  let assets: typeof import("../buchhaltung/assets-buchen.ts");
  const actor = "erwerb-anlage";

  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("./documents.ts");
    ebilanz = await import("../jahreserklaerung/ebilanz.ts");
    stammdaten = await import("../stammdaten/index.ts");
    assets = await import("../buchhaltung/assets-buchen.ts");
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
  });

  it.each(["SKR03", "SKR04"] as const)("%s: Anlagenspiegel 2026 passt zur Bilanz, Anlage im Jahr der Buchung", async (kontenrahmen) => {
    await leeren(sql)`truncate document_cancellations, vat_returns, write_offs, allocations, cash_entries, bank_transactions,
      bank_imports, bank_accounts, asset_depreciations, assets, journal_lines, journal_entries, document_amounts, document_splits,
      documents, year_closings, annual_submissions, residual_terms, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, kontenrahmen, versteuerung, rechtsform, journal_ab)
      values (1, 'Nordlicht GmbH', 'Hafenallee 3', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY',
              ${kontenrahmen}, 'soll', 'gmbh', 2026)`;
    const { id } = await documents.uploadDocument(actor, { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 21, 46]), filename: "erwerb-anlage.jpg" });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Wiener Maschinen GmbH",
        supplierUstId: "ATU12345675",
        invoiceNumber: "WM-1",
        documentDate: "2027-01-10",
        dueDate: null,
        serviceFrom: "2026-11-20",
        serviceTo: null,
        category: "anlage",
        payment: "bank",
        note: "",
        reverseCharge: "ig_erwerb",
        vorsteuerAnteil: null,
        currency: "EUR",
        exchangeRate: null,
        amounts: [{ taxRate: 1900, net: 500_000, tax: 0 }],
        asset: { name: "Fräse", kind: "sonstiges", method: "linear", usefulLifeMonths: 60 },
      }),
    );
    await documents.bookDocument(actor, id);

    const [buchung] = await sql`select date::text as date from journal_entries where source_type = 'document' and source_id = ${id}`;
    const [anlage] = await sql`select acquisition_date::text as date from assets where document_id = ${id}`;
    // Anlagenkonto und Anlagenverzeichnis im selben Jahr
    expect.soft([buchung!.date.slice(0, 4), anlage!.date.slice(0, 4)]).toEqual([buchung!.date.slice(0, 4), buchung!.date.slice(0, 4)]);

    // Wie zum Jahresabschluss: die AfA 2026 buchen (ab Dezember, dem Monat der Buchung), dann passt der Anlagenspiegel
    await assets.bookDepreciation(actor, 2026, "2026-12-31");
    const company = await stammdaten.loadCompany();
    const { daten } = await ebilanz.ebilanzDaten(2026, company);
    expect(() => ebilanzPruefen({ year: 2026, ...daten })).not.toThrow();
  });

  // Degressive AfA nur bei Anschaffung im Zeitraum des § 7 Abs. 2 EStG (ab 01.07.2025). Lieferung im Mai, Rechnung im Juli:
  // Haben schafft die Anlage zum 30.06.2025 an, also muss auch „Vor dem Buchen“ dieses Datum prüfen, nicht das Belegdatum
  it("degressive AfA: Vor dem Buchen prüft den Tag der Anschaffung, nicht das Belegdatum", async () => {
    await leeren(sql)`truncate document_cancellations, vat_returns, write_offs, allocations, cash_entries, bank_transactions,
      bank_imports, bank_accounts, asset_depreciations, assets, journal_lines, journal_entries, document_amounts, document_splits,
      documents, year_closings, annual_submissions, residual_terms, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, kontenrahmen, versteuerung, rechtsform, journal_ab)
      values (1, 'Nordlicht GmbH', 'Hafenallee 3', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY',
              'SKR04', 'soll', 'gmbh', 2025)`;
    const { id } = await documents.uploadDocument(actor, { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 22, 47]), filename: "erwerb-degressiv.jpg" });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Wiener Maschinen GmbH",
        supplierUstId: "ATU12345675",
        invoiceNumber: "WM-2",
        documentDate: "2025-07-15",
        dueDate: null,
        serviceFrom: "2025-05-10",
        serviceTo: null,
        category: "anlage",
        payment: "bank",
        note: "",
        reverseCharge: "ig_erwerb",
        vorsteuerAnteil: null,
        currency: "EUR",
        exchangeRate: null,
        amounts: [{ taxRate: 1900, net: 500_000, tax: 0 }],
        asset: { name: "Fräse", kind: "sonstiges", method: "degressiv", usefulLifeMonths: 60 },
      }),
    );
    await expect(documents.bookDocument(actor, id)).rejects.toThrow(/^Noch nicht bereit: .*degressiv/i);
  });
  // Lässt sich am Tag der Entstehung nicht buchen (Jahr 2027 abgeschlossen), bucht Haben zum Belegdatum und schafft die Anlage
  // dann am 10.01.2028 an, nach dem Zeitraum der degressiven AfA: Vor dem Buchen muss das sagen, statt an der Datenbank zu scheitern
  it("degressive AfA: Rückfall auf das Belegdatum prüft dieses Datum", async () => {
    await leeren(sql)`truncate document_cancellations, vat_returns, write_offs, allocations, cash_entries, bank_transactions,
      bank_imports, bank_accounts, asset_depreciations, assets, journal_lines, journal_entries, document_amounts, document_splits,
      documents, year_closings, annual_submissions, residual_terms, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, kontenrahmen, versteuerung, rechtsform, journal_ab)
      values (1, 'Nordlicht GmbH', 'Hafenallee 3', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY',
              'SKR03', 'soll', 'gmbh', 2027)`;
    await sql`insert into year_closings (year) values (2027)`;
    const { id } = await documents.uploadDocument(actor, { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 23, 48]), filename: "erwerb-rueckfall.jpg" });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Wiener Maschinen GmbH",
        supplierUstId: "ATU12345675",
        invoiceNumber: "WM-3",
        documentDate: "2028-01-10",
        dueDate: null,
        serviceFrom: "2027-11-20",
        serviceTo: null,
        category: "anlage",
        payment: "bank",
        note: "",
        reverseCharge: "ig_erwerb",
        vorsteuerAnteil: null,
        currency: "EUR",
        exchangeRate: null,
        amounts: [{ taxRate: 1900, net: 500_000, tax: 0 }],
        asset: { name: "Fräse", kind: "sonstiges", method: "degressiv", usefulLifeMonths: 60 },
      }),
    );
    await expect(documents.bookDocument(actor, id)).rejects.toThrow(/^Noch nicht bereit: .*degressiv/i);
  });
});

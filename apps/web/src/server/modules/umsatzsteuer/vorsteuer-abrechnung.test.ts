import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * Vorsteuer-Nebenbuch einer Abrechnung mit Privatanteil (#3005): Die Aufstellung trägt 20 % privat (Kosten 1.190,00 €),
 * gebucht wird die Differenz 357,00 € (300,00 € + 57,00 €); die Entnahme ist 20 % davon: 60,00 € + 11,40 €, betrieblich
 * bleiben 240,00 € + 45,60 €. Die Entnahme der Aufstellung (238,00 €) gilt nicht für die Differenz. Alle Beträge erfunden.
 */
describe.skipIf(!testDatabaseUrl)("Privatanteil einer Abrechnung im Vorsteuer-Nebenbuch (Postgres, #3005)", () => {
  let sql: postgres.Sql;
  let documents: typeof import("../belege/documents.ts");
  let vorsteuer: typeof import("./vorsteuer-belege.ts");
  let db: typeof import("../../db/index.ts").db;
  const actor = "vorsteuer-abrechnung-test";
  let seq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("../belege/documents.ts");
    vorsteuer = await import("./vorsteuer-belege.ts");
    db = (await import("../../db/index.ts")).db;
  }, 30_000);
  afterAll(async () => {
    await sql?.end();
  });

  it("mindert die Vorsteuer um die Entnahme der Differenz, nicht der Aufstellung", async () => {
    await leeren(sql)`truncate document_cancellations, document_settlements, vat_returns, write_offs, allocations,
      bank_transactions, bank_imports, bank_accounts, cash_entries, asset_depreciations, assets, journal_lines,
      journal_entries, document_splits, document_amounts, documents, year_closings, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Testweg 1', '93047', 'Regensburg', 'test@example.com', '198/113/10010', 'BY', 'ist', 'SKR03')`;
    seq++;
    const { id } = await documents.uploadDocument(actor, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seq % 256, Math.floor(seq / 256), 61]),
      filename: `vorsteuer-abrechnung-${seq}.jpg`,
    });
    await documents.updateDocument(actor, id, {
      supplierName: "Beispiel Hausverwaltung",
      supplierUstId: "",
      invoiceNumber: `AW-${seq}`,
      documentDate: "2026-09-15",
      dueDate: null,
      category: null,
      ownAccountId: null,
      payment: "bank",
      note: "",
      privateShare: 0,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      positions: [
        { category: "miete", ownAccountId: null, taxRate: 1900, net: 80_000, tax: null, description: "", parentId: null },
        {
          category: "privatentnahme",
          ownAccountId: null,
          taxRate: 1900,
          net: 20_000,
          tax: null,
          description: "",
          parentId: 1,
          allocation: { kind: "area" as const, business: 4, total: 5 },
        },
      ],
      amounts: [{ taxRate: 1900, net: 0, tax: 0, vorsteuerAnteil: 10_000 }],
      statedGross: null,
      abrechnung: { aufwand: 119_000, zahlungen: [83_300], saldo: 35_700, kostensumme: 119_000, betrag: 35_700 },
    } as Parameters<typeof documents.updateDocument>[2]);
    await documents.bookDocument(actor, id);
    const { inputTax } = await vorsteuer.vorsteuerAusBelegen({ year: 2026, month: 9 }, db);
    const zeile = inputTax.find((z) => z.documentId === id);
    expect(zeile).toBeDefined();
    expect({ base: zeile!.base, tax: zeile!.tax }).toEqual({ base: 24_000, tax: 4_560 });
  }, 30_000);
});

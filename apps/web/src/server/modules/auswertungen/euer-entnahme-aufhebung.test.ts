import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

// § 11 Abs. 2 EStG: Ausgaben wirken im Abflussjahr; eine spätere Aufhebung hebt die ursprüngliche Zahlung exakt auf,
// auch wenn dazwischen eine weitere Teilzahlung lag (docs/auswertungen.md, #2041).
// Quelle: https://www.gesetze-im-internet.de/estg/__11.html
describe.skipIf(!testDatabaseUrl)("EÜR: Beleg mit Entnahmezeile bei Aufhebung einer früheren Teilzahlung", () => {
  let sql: postgres.Sql;
  let documents: typeof import("../belege/documents.ts");
  let bank: typeof import("../bank/index.ts");
  let journal: typeof import("./euer-quelle.ts");
  let db: typeof import("../../db/index.ts").db;
  let seq = 0;
  const actor = "review-2132";

  beforeAll(async () => {
    sql = await setupTestDb();
    db = (await import("../../db/index.ts")).db;
    documents = await import("../belege/documents.ts");
    bank = await import("../bank/index.ts");
    journal = await import("./euer-quelle.ts");
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
  });

  async function pay(documentId: string, date: string, amount: number) {
    const [account] = await sql`select id from bank_accounts limit 1`;
    const [imported] = await sql`insert into bank_imports(bank_account_id,filename,sha256,format,added,skipped)
      values(${account!.id},'synthetisch.csv',${`review-2132-${++seq}`},'csv',1,0) returning id`;
    const [transaction] = await sql`insert into bank_transactions(bank_account_id,import_id,booking_date,amount,purpose,dedup_hash)
      values(${account!.id},${imported!.id},${date},${amount},'Testzahlung',${`review-2132-${seq}`}) returning id`;
    await bank.allocate(actor, { kind: "document", transactionId: transaction!.id as string, documentId, amount });
    const [allocation] = await sql`select id from allocations where transaction_id=${transaction!.id} and reverses_id is null`;
    return allocation!.id as string;
  }

  async function values(year: number) {
    const result = await journal.euerAusDemJournal(year, db);
    return {
      telefon: result.ausgaben.find((line) => line.key === "ausgabe:telefon")?.amount ?? 0,
      vorsteuer: result.ausgaben.find((line) => line.key === "vorsteuer")?.amount ?? 0,
    };
  }

  it.each([
    { kr: "SKR03", art: "ist" },
    { kr: "SKR04", art: "soll" },
  ] as const)("$kr/$art: Aufhebung der ersten von zwei Teilzahlungen im Folgejahr dreht exakt die erste Zahlung um", async ({ kr, art }) => {
    await leeren(sql)`truncate document_cancellations, document_settlements, vat_returns, write_offs, allocations,
      bank_transactions, bank_imports, bank_accounts, cash_entries, asset_depreciations, assets,
      journal_lines, journal_entries, document_splits, document_amounts, documents, year_closings, company cascade`;
    await sql`insert into company(id,name,strasse,plz,ort,email,steuernummer,bundesland,versteuerung,kontenrahmen)
      values(1,'Testfirma','Testweg 1','93047','Regensburg','test@example.com','198/113/10010','BY',${art},${kr})`;
    await sql`insert into bank_accounts(name,iban) values('Testkonto','DE89370400440532013000')`;
    const { id } = await documents.uploadDocument(actor, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, ++seq]),
      filename: `review-2132-${seq}.jpg`,
    });
    // 5.001 Cent netto + 950 Cent Steuer = 5.951 Cent brutto; 30 % privat -> 3.501 Telefon + 665 Vorsteuer + 1.785 Entnahme
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Testlieferant",
        supplierUstId: "",
        invoiceNumber: `R-${seq}`,
        documentDate: "2025-03-01",
        dueDate: null,
        category: "telefon",
        note: "",
        payment: "bank",
        privateShare: 30,
        amounts: [{ taxRate: 1900, net: 5_001, tax: 950 }],
      }),
    );
    await documents.bookDocument(actor, id);

    // Rate 1 (2.975 Cent): 1.751 Telefon (mit Rest +1 Cent), 332 Vorsteuer
    const first = await pay(id, "2025-03-05", -2_975);
    expect(await values(2025)).toEqual({ telefon: 1_751, vorsteuer: 332 });

    // Rate 2 (2.975 Cent): 1.749 Telefon, 333 Vorsteuer -> zusammen 3.500 Telefon, 665 Vorsteuer (5.950 von 5.951 bezahlt)
    await pay(id, "2025-03-10", -2_975);
    expect(await values(2025)).toEqual({ telefon: 3_500, vorsteuer: 665 });

    // Aufhebung von Rate 1 im Folgejahr: muss exakt Rate 1 (-1.751 Telefon, -332 Vorsteuer) zurücknehmen, nicht Rate 2 (-1.749 / -333)
    await bank.reverseAllocation(actor, first, "2026-01-15");
    expect(await values(2025)).toEqual({ telefon: 3_500, vorsteuer: 665 });
    expect(await values(2026)).toEqual({ telefon: -1_751, vorsteuer: -332 });

    // Restzahlung von 2.976 Cent in 2026: über beide Jahre zusammen exakt der gebuchte Beleg (3.501 Telefon, 665 Vorsteuer)
    await pay(id, "2026-02-01", -2_976);
    expect(await values(2026)).toEqual({ telefon: 1, vorsteuer: 0 });
  });
});

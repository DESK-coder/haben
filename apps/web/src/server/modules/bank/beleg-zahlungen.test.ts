import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/**
 * Zahlungen am Eingangsbeleg (#2187): je aktive Bankzuordnung bzw. Kassenzeile eine Zeile, Betrag aus Sicht des Belegs,
 * aufgehobene Zuordnungen und die übrigen Teile einer Aufteilung nicht. Gebucht wird dabei nichts Neues; der Kontenrahmen
 * spielt trotzdem einmal mit, damit die Zuordnung in beiden Rahmen dieselben Zeilen liefert.
 */
describe.skipIf(!testDatabaseUrl)("Zahlungen am Beleg (Postgres, #2187)", () => {
  let bank: typeof import("./index.ts");
  let documents: typeof import("../belege/index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let sequence = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("./index.ts");
    documents = await import("../belege/index.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate document_settlements, document_cancellations, write_offs, allocations, cash_entries, bank_transactions, bank_imports,
      bank_accounts, journal_lines, journal_entries, document_amounts, documents, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', 'ist', 'SKR03')`;
  });

  /** Gebuchter Beleg über netto + 19 %; Gutschriften mit negativem Netto */
  async function bookedDocument(payment: "bank" | "kasse", net: number, supplierName = "Codewerk Lizenzen GmbH") {
    sequence++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, sequence % 256, 41]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `beleg-${sequence}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName,
        supplierUstId: "",
        invoiceNumber: `L-${sequence}`,
        documentDate: "2026-09-15",
        dueDate: null,
        category: "software",
        payment,
        note: "",
        amounts: [{ taxRate: 1900, net, tax: Math.round(net * 0.19) }],
      }),
    );
    await documents.bookDocument(actor, id);
    return id;
  }

  /** Umsätze im Kontoauszug (DKB-CSV), Beträge wie „-119,00“ */
  async function importRows(rows: [datum: string, betrag: string][]) {
    const header = `"Girokonto";"DE12 1203 0000 1234 5678 90"\n""\n`;
    const columns = `"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n`;
    const lines = rows.map(([datum, betrag], i) =>
      [datum, datum, "Gebucht", "Testfirma", "Codewerk Lizenzen GmbH", `Zahlung ${i}`, "Ausgang", "DE02100100100006820101", betrag, "", "", ""]
        .map((c) => `"${c}"`)
        .join(";"),
    );
    await bank.importStatement(actor, { bytes: new TextEncoder().encode(`${header + columns + lines.join("\n")}\n`), filename: `a-${sequence}.csv` }, null);
  }

  const txId = async (amount: number) => (await sql`select id from bank_transactions where amount = ${amount}`)[0]!.id as string;

  for (const kontenrahmen of ["SKR03", "SKR04"] as const) {
    it(`Teilzahlungen über zwei Umsätze stehen je einzeln, nach Datum, mit Umsatz und Betrag aus Sicht des Belegs (${kontenrahmen})`, async () => {
      await sql`update company set kontenrahmen = ${kontenrahmen}`;
      const id = await bookedDocument("bank", 20_000); // 238,00
      await importRows([
        ["24.09.26", "-138,00"],
        ["20.09.26", "-100,00"],
      ]);
      await bank.allocate(actor, { kind: "document", transactionId: await txId(-13_800), documentId: id, amount: -13_800 });
      await bank.allocate(actor, { kind: "document", transactionId: await txId(-10_000), documentId: id, amount: -10_000 });

      expect((await bank.documentPaymentList(id)).map((p) => [p.via, p.date, p.amount, p.transactionId, p.cashNumber, p.reversed])).toEqual([
        ["bank", "2026-09-20", 10_000, await txId(-10_000), null, false],
        ["bank", "2026-09-24", 13_800, await txId(-13_800), null, false],
      ]);
    }, 30_000);
  }

  it("Zuordnung unter „Zugeordnet“ trägt Art und Dateiname des Belegs für die Vorschau (#2187)", async () => {
    const id = await bookedDocument("bank", 10_000); // 119,00
    await importRows([["20.09.26", "-119,00"]]);
    const transactionId = await txId(-11_900);
    await bank.allocate(actor, { kind: "document", transactionId, documentId: id, amount: -11_900 });
    const [zuordnung] = (await bank.transactionDetail(transactionId))!.allocations;
    expect(zuordnung).toMatchObject({ documentId: id, documentMimeType: "image/jpeg", documentFilename: `beleg-${sequence}.jpg` });
  }, 30_000);

  it("Eine aufgehobene Zuordnung erscheint nicht, auch nicht ihre Gegenzeile", async () => {
    const id = await bookedDocument("bank", 10_000); // 119,00
    await importRows([["20.09.26", "-119,00"]]);
    await bank.allocate(actor, { kind: "document", transactionId: await txId(-11_900), documentId: id, amount: -11_900 });
    const [allocation] = await sql`select id from allocations where document_id = ${id}`;
    await bank.reverseAllocation(actor, allocation!.id as string, "2026-09-25");

    expect(await bank.documentPaymentList(id)).toEqual([]);
  }, 30_000);

  it("Aus einer Aufteilung nur der Teil dieses Belegs, nicht die übrigen Teile", async () => {
    const a = await bookedDocument("bank", 10_000); // 119,00
    const b = await bookedDocument("bank", 5_000, "Druckerei Nord KG"); // 59,50
    await importRows([["20.09.26", "-178,50"]]);
    await bank.allocateSplit(actor, {
      transactionId: await txId(-17_850),
      parts: [
        { kind: "document", documentId: a, amount: -11_900 },
        { kind: "document", documentId: b, amount: -5_950 },
      ],
    });

    expect((await bank.documentPaymentList(a)).map((p) => p.amount)).toEqual([11_900]);
    expect((await bank.documentPaymentList(b)).map((p) => p.amount)).toEqual([5_950]);
  }, 30_000);

  it("Gutschrift: die Erstattung steht mit Minus, wie der Betrag des Belegs", async () => {
    const id = await bookedDocument("bank", -5_000); // −59,50
    await importRows([["20.09.26", "59,50"]]);
    await bank.allocate(actor, { kind: "document", transactionId: await txId(5_950), documentId: id, amount: 5_950 });

    expect((await bank.documentPaymentList(id)).map((p) => [p.via, p.amount])).toEqual([["bank", -5_950]]);
  }, 30_000);

  it("Bar aus der Kasse: die Zeile im Kassenbuch mit ihrer Nummer", async () => {
    await bank.createCashEntry(actor, { kind: "einlage", date: "2026-09-01", amount: 50_000, text: "Wechselgeld" }, "2026-09-30");
    const id = await bookedDocument("kasse", 2_000); // 23,80

    expect((await bank.documentPaymentList(id)).map((p) => [p.via, p.date, p.amount, p.cashNumber, p.transactionId])).toEqual([
      ["bar", "2026-09-15", 2_380, 2, null],
    ]);
  }, 30_000);
});

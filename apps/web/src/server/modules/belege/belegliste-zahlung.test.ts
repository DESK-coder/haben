import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "./test-kontierung.ts";

/**
 * Zahlungsstand in der Belegliste (#2187): Gebuchte Belege über das Geschäftskonto zeigen „Bezahlt“, „Teilbezahlt“ oder
 * „Offen“ wie die Rechnungsliste; bar, privat, storniert und ungebucht bleiben ohne. Gebucht wird dabei nichts Neues,
 * der Kontenrahmen spielt trotzdem einmal mit.
 */
describe.skipIf(!testDatabaseUrl)("Belegliste mit Zahlungsstand (Postgres, #2187)", () => {
  let bank: typeof import("../bank/index.ts");
  let documents: typeof import("./index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let sequence = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("../bank/index.ts");
    documents = await import("./index.ts");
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

  /** Beleg über netto + 19 %, gebucht, sofern nicht `buchen: false` */
  async function beleg(supplierName: string, net: number, payment: "bank" | "kasse" | "privat", { dueDate = null as string | null, buchen = true } = {}) {
    sequence++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, sequence % 256, 43]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `beleg-${sequence}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName,
        supplierUstId: "",
        invoiceNumber: `Z-${sequence}`,
        documentDate: "2026-09-15",
        dueDate,
        category: "software",
        payment,
        note: "",
        amounts: [{ taxRate: 1900, net, tax: Math.round(net * 0.19) }],
      }),
    );
    if (buchen) await documents.bookDocument(actor, id);
    return id;
  }

  /** Umsätze im Kontoauszug (DKB-CSV), Beträge wie „-119,00“ */
  async function importRows(rows: [datum: string, betrag: string][]) {
    const header = `"Girokonto";"DE12 1203 0000 1234 5678 90"\n""\n`;
    const columns = `"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n`;
    const lines = rows.map(([datum, betrag], i) =>
      [datum, datum, "Gebucht", "Testfirma", "Lieferant", `Zahlung ${i}`, "Ausgang", "DE02100100100006820101", betrag, "", "", ""]
        .map((c) => `"${c}"`)
        .join(";"),
    );
    await bank.importStatement(actor, { bytes: new TextEncoder().encode(`${header + columns + lines.join("\n")}\n`), filename: `z-${sequence}.csv` }, null);
  }

  const txId = async (amount: number) => (await sql`select id from bank_transactions where amount = ${amount}`)[0]!.id as string;
  const txAm = async (bookingDate: string) => (await sql`select id from bank_transactions where booking_date = ${bookingDate}`)[0]!.id as string;
  const liste = async (sort?: "status") => (await documents.belegliste(sort ? { sort, dir: "auf" } : {}, "SKR03")).documents;
  const zahlungVon = async (id: string) => (await liste()).find((d) => d.id === id)!.zahlung;

  for (const kontenrahmen of ["SKR03", "SKR04"] as const) {
    it(`ganz bezahlt über zwei Umsätze: „bezahlt“ am Tag der letzten Zahlung (${kontenrahmen})`, async () => {
      await sql`update company set kontenrahmen = ${kontenrahmen}`;
      const id = await beleg("Großhandel Nord GmbH", 20_000, "bank"); // 238,00
      await importRows([
        ["24.09.26", "-138,00"],
        ["20.09.26", "-100,00"],
      ]);
      await bank.allocate(actor, { kind: "document", transactionId: await txId(-10_000), documentId: id, amount: -10_000 });
      expect(await zahlungVon(id)).toEqual({ stand: "teilbezahlt", bezahlt: 10_000, brutto: 23_800, am: "2026-09-20", faellig: null });
      await bank.allocate(actor, { kind: "document", transactionId: await txId(-13_800), documentId: id, amount: -13_800 });
      expect(await zahlungVon(id)).toEqual({ stand: "bezahlt", bezahlt: 23_800, brutto: 23_800, am: "2026-09-24", faellig: null });
    }, 30_000);
  }

  it("offen mit Fälligkeit; nach aufgehobener Zuordnung wieder offen", async () => {
    const id = await beleg("Werkzeug Kontor KG", 5_000, "bank", { dueDate: "2026-10-01" }); // 59,50
    expect(await zahlungVon(id)).toEqual({ stand: "offen", bezahlt: 0, brutto: 5_950, am: null, faellig: "2026-10-01" });
    await importRows([["20.09.26", "-59,50"]]);
    await bank.allocate(actor, { kind: "document", transactionId: await txId(-5_950), documentId: id, amount: -5_950 });
    expect((await zahlungVon(id))?.stand).toBe("bezahlt");
    const [allocation] = await sql`select id from allocations where document_id = ${id}`;
    await bank.reverseAllocation(actor, allocation!.id as string, "2026-09-25");
    expect((await zahlungVon(id))?.stand).toBe("offen");
  }, 30_000);

  it("mit erhaltenem Skonto ausgebucht: bezahlt, am Tag der Ausbuchung", async () => {
    const id = await beleg("Druckerei Süd GmbH", 10_000, "bank"); // 119,00
    await importRows([["20.09.26", "-116,62"]]);
    await bank.allocate(actor, { kind: "document", transactionId: await txId(-11_662), documentId: id, amount: -11_662 });
    await bank.writeOff(actor, { kind: "skontoErhalten", documentId: id, date: "2026-09-22" });
    expect(await zahlungVon(id)).toMatchObject({ stand: "bezahlt", am: "2026-09-22" });
  }, 30_000);

  it("Verrechnung mit einer Gutschrift: die Gutschrift ist bezahlt, die Rechnung teilbezahlt, am Tag der Aufrechnung", async () => {
    const rechnung = await beleg("Codewerk Lizenzen GmbH", 10_000, "bank"); // 119,00
    const gutschrift = await beleg("Codewerk Lizenzen GmbH", -4_000, "bank"); // −47,60
    await bank.settleDocuments(actor, { documentId: rechnung, counterDocumentId: gutschrift, amount: 4_760, date: "2026-09-21", note: "Gutschrift G-1" });
    expect(await zahlungVon(rechnung)).toEqual({ stand: "teilbezahlt", bezahlt: 4_760, brutto: 11_900, am: "2026-09-21", faellig: null });
    expect(await zahlungVon(gutschrift)).toEqual({ stand: "bezahlt", bezahlt: -4_760, brutto: -4_760, am: "2026-09-21", faellig: null });
  }, 30_000);

  it("Befund TDD-Review: falscher Umsatz zugeordnet und aufgehoben, dann der richtige: bezahlt am Tag des richtigen Umsatzes", async () => {
    const id = await beleg("Werkzeug Kontor KG", 5_000, "bank"); // 59,50
    // Zwei Abbuchungen über denselben Betrag; zuerst die falsche (24.09.) erwischt, z. B. aus dem Vorschlag
    await importRows([
      ["24.09.26", "-59,50"],
      ["20.09.26", "-59,50"],
    ]);
    await bank.allocate(actor, { kind: "document", transactionId: await txAm("2026-09-24"), documentId: id, amount: -5_950 });
    const [falsch] = await sql`select id from allocations where document_id = ${id}`;
    await bank.reverseAllocation(actor, falsch!.id as string, "2026-09-25");
    await bank.allocate(actor, { kind: "document", transactionId: await txAm("2026-09-20"), documentId: id, amount: -5_950 });
    expect(await zahlungVon(id)).toMatchObject({ stand: "bezahlt", bezahlt: 5_950, am: "2026-09-20" });
  }, 30_000);

  it("Befund TDD-Review: erhaltenes Skonto ausgebucht und aufgehoben, Rest per Bank: bezahlt am Tag der Bankzahlung", async () => {
    const id = await beleg("Druckerei Süd GmbH", 10_000, "bank"); // 119,00
    await importRows([
      ["20.09.26", "-116,62"],
      ["26.09.26", "-2,38"],
    ]);
    await bank.allocate(actor, { kind: "document", transactionId: await txAm("2026-09-20"), documentId: id, amount: -11_662 });
    await bank.writeOff(actor, { kind: "skontoErhalten", documentId: id, date: "2026-09-22" });
    const [skonto] = await sql`select id from write_offs where document_id = ${id}`;
    // Der Lieferant erkennt das Skonto nicht an; aufgehoben am 30.09., der Rest kam schon am 26.09. vom Konto
    await bank.reverseWriteOff(actor, skonto!.id as string, "2026-09-30");
    await bank.allocate(actor, { kind: "document", transactionId: await txAm("2026-09-26"), documentId: id, amount: -238 });
    expect(await zahlungVon(id)).toMatchObject({ stand: "bezahlt", bezahlt: 11_900, am: "2026-09-26" });
  }, 30_000);

  it("Befund Selbstprüfung: viele Belege sprengen die Abfragen nicht (je Abfrage ein Array statt einer Liste von Parametern)", async () => {
    const rechnungen = await import("../rechnungen/index.ts");
    // Ab 65 534 Parametern je Abfrage lehnt der Treiber ab; mit drei Tabellen je Abfrage trafen das schon 21 845 Belege
    const ids = Array.from({ length: 25_000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect((await rechnungen.paidByTarget("document_id", ids)).size).toBe(0);
    expect((await rechnungen.documentLastSettledOn(ids)).size).toBe(0);
  }, 30_000);

  it("Befund TDD-Review 2: Verrechnung mit der Gutschrift aufgehoben, dann ganz per Bank bezahlt: bezahlt am Tag der Bankzahlung", async () => {
    const rechnung = await beleg("Codewerk Lizenzen GmbH", 10_000, "bank"); // 119,00
    const gutschrift = await beleg("Codewerk Lizenzen GmbH", -4_000, "bank"); // −47,60
    await bank.settleDocuments(actor, { documentId: rechnung, counterDocumentId: gutschrift, amount: 4_760, date: "2026-09-21", note: "Gutschrift G-1" });
    const [zeile] = await sql`select id from document_settlements where document_id = ${rechnung}`;
    // Die Gutschrift war schon erstattet; Verrechnung am 25.09. aufgehoben, die Rechnung ging am 20.09. ganz vom Konto
    await bank.reverseSettlement(actor, zeile!.id as string, "2026-09-25");
    await importRows([["20.09.26", "-119,00"]]);
    await bank.allocate(actor, { kind: "document", transactionId: await txAm("2026-09-20"), documentId: rechnung, amount: -11_900 });
    expect(await zahlungVon(rechnung)).toMatchObject({ stand: "bezahlt", bezahlt: 11_900, am: "2026-09-20" });
  }, 30_000);

  it("bar, privat, storniert und ungebucht: kein Zahlungsstand", async () => {
    await bank.createCashEntry(actor, { kind: "einlage", date: "2026-09-01", amount: 50_000, text: "Wechselgeld" }, "2026-09-30");
    const bar = await beleg("Tankstelle Am Ring", 2_000, "kasse");
    const privat = await beleg("Buchhandlung", 1_000, "privat");
    const storniert = await beleg("Storniert GmbH", 1_000, "bank");
    await documents.cancelDocument(actor, storniert, { reason: "", allocationIds: [] }, "2026-09-20");
    const neu = await beleg("Noch zu prüfen", 1_000, "bank", { buchen: false });
    const zeilen = await liste();
    for (const id of [bar, privat, storniert, neu]) expect(zeilen.find((d) => d.id === id)!.zahlung).toBeNull();
  }, 30_000);

  it("nach Status sortiert die Liste nach dem Zahlungsstand, wie die Zelle ihn zeigt", async () => {
    const offen = await beleg("A offen", 1_000, "bank");
    const privat = await beleg("B privat", 1_000, "privat");
    const bezahlt = await beleg("C bezahlt", 1_000, "bank");
    await importRows([["20.09.26", "-11,90"]]);
    await bank.allocate(actor, { kind: "document", transactionId: await txId(-1_190), documentId: bezahlt, amount: -1_190 });
    expect((await liste("status")).map((d) => d.id)).toEqual([bezahlt, privat, offen]);
  }, 30_000);
});

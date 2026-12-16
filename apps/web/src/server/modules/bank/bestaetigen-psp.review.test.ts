import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/*
 * Unabhängiges TDD-Review zu #1847 (PR #2426): Randfälle der Sammelbestätigung auf Zahlungsdienstleister-Konten.
 */

describe.skipIf(!testDatabaseUrl)("Sammelbestätigung Zahlungsdienstleister: Review-Fälle (Postgres)", () => {
  let bank: typeof import("./index.ts");
  let bestaetigen: typeof import("./bestaetigen.ts");
  let documents: typeof import("../belege/index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let folge = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("./index.ts");
    bestaetigen = await import("./bestaetigen.ts");
    documents = await import("../belege/index.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function firma() {
    await leeren(sql)`truncate write_offs, allocations, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries,
      invoice_lines, invoices, invoice_number_counters, contact_versions, contacts, documents, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen,
                                   payment_term_days, rechtsform, kleinunternehmer)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', 'soll', 'SKR03', 14, 'einzelunternehmen', false)`;
  }

  async function gutschriftBeleg(date: string, net: number, tax: number) {
    folge++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, folge % 256, 41]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `gutschrift-${folge}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Codewerk Lizenzen GmbH",
        supplierUstId: "",
        invoiceNumber: `GS-2026-${folge}`,
        documentDate: date,
        dueDate: null,
        category: "software",
        payment: "bank",
        note: "",
        erstattetBezahltes: true,
        amounts: [{ taxRate: 1900, net, tax }],
      }),
    );
    await documents.bookDocument(actor, id);
    return id;
  }

  const idVon = async (purpose: string) => (await sql<{ id: string }[]>`select id from bank_transactions where purpose = ${purpose}`)[0]!.id;

  async function vorschlag(purpose: string) {
    const konten = await bank.listAccounts();
    const rows = await bank.listTransactions(
      konten.map((k) => k.id),
      "offen",
      "",
    );
    const { mitHinweisen } = await import("./umsatzauswahl.ts");
    const mit = await mitHinweisen(rows, await bank.openItems(), await bank.ownAccounts(), konten);
    return mit.find((r) => r.purpose === purpose)?.bestaetigung ?? null;
  }

  it("englischer Etsy-CSV-Eintrag der unbekannten Art Payment bleibt trotz betragsgleichem Beleg offen", async () => {
    await firma();
    const docId = await gutschriftBeleg("2025-03-31", -556, -106);
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id: docId, type: "document", open: 662 }));

    const konto = await bank.createProviderAccount(actor, { name: "Etsy", provider: "etsy" });
    const csv = [
      'Date,Type,Title,Info,Currency,Amount,"Fees & Taxes",Net,"Tax Details"',
      '"March 31, 2025",Payment,"Credit card payment",,EUR,€6.62,--,€6.62,--',
    ].join("\n");
    const imported = await bank.importStatement(actor, { bytes: new TextEncoder().encode(csv), filename: "etsy-en.csv" }, konto.id);
    expect(imported.added).toBe(1);
    expect(imported.warnings).toEqual([expect.stringContaining("unbekannter Art (Payment)")]);

    const zweck = "Payment · Credit card payment";
    expect(await vorschlag(zweck)).toBeNull();
    await expect(bestaetigen.bestaetigeVorschlaege(actor, [await idVon(zweck)])).rejects.toThrow(/nichts gebucht/);
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id: docId, type: "document", open: 662 }));
  });

  it.each([
    ["Non-reference credit payment", "3DD00000DD0000001"],
    ["Mass Payment", "3DD00000DD0000002"],
    ["Buyer Credit payment", "3DD00000DD0000003"],
  ])("englischer PayPal-CSV-Typ „%s“ (keine Kundenzahlung laut T-Code-Referenz) bleibt trotz betragsgleichem Beleg offen", async (typ, code) => {
    await firma();
    const docId = await gutschriftBeleg("2026-02-12", -587, -112);
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id: docId, type: "document", open: 699 }));

    const konto = await bank.createProviderAccount(actor, { name: "PayPal", provider: "paypal" });
    const csv = [
      "Date,Time,TimeZone,Name,Type,Status,Currency,Gross,Fee,Net,Transaction ID,Balance,Balance Impact",
      `12/02/2026,09:14:02,CET,PayPal,${typ},Completed,EUR,6.99,0.00,6.99,${code},6.99,Credit`,
    ].join("\n");
    expect(await bank.importStatement(actor, { bytes: new TextEncoder().encode(csv), filename: "paypal-en.csv" }, konto.id)).toMatchObject({ added: 1 });

    const zweck = `${typ} · ${code}`;
    expect(await vorschlag(zweck)).toBeNull();
    await expect(bestaetigen.bestaetigeVorschlaege(actor, [await idVon(zweck)])).rejects.toThrow(/nichts gebucht/);
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id: docId, type: "document", open: 699 }));
  });
});

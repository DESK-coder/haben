import type { ExpenseCategory } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "./test-kontierung.ts";

/*
 * Eigener Steuersatz am Eingangsbeleg (#696): der Durchschnittssatz eines Land- oder Forstwirts nach § 24 UStG
 * (https://www.gesetze-im-internet.de/ustg_1980/__24.html), seit 2025 7,8 %. Der Lieferant schuldet die Steuer und weist
 * sie aus, sie ist abziehbare Vorsteuer (§ 15 Abs. 1 Nr. 1 UStG) in Kz 66, gebucht auf „Abziehbare Vorsteuer“ (DATEV SKR03
 * 1570, SKR04 1400). Erst mit der Bestätigung am Beleg, damit ausländische Umsatzsteuer nicht als Vorsteuer durchrutscht.
 * Je Kontenrahmen und Versteuerung; Kz 66 aus dem Journal und aus den Nebenbüchern gleich. Erfundene Beträge.
 */

const ACCOUNTS_OF = {
  SKR03: { goods: "3200", inputTax19: "1576", inputTax16: "1575", inputTax5: "1568", custom: "1570", interim: "1548", payables: "1600" },
  SKR04: { goods: "5200", inputTax19: "1406", inputTax16: "1405", inputTax5: "1403", custom: "1400", interim: "1434", payables: "3300" },
} as const;

describe.skipIf(!testDatabaseUrl)("Durchschnittssatz § 24: Skonto, Storno mit Neuerfassung und REST-API (Postgres, #696)", () => {
  let documents: typeof import("./documents.ts");
  let figures: typeof import("../umsatzsteuer/vat-figures.ts");
  let bank: typeof import("../bank/index.ts");
  let cancellation: typeof import("./cancellation.ts");
  let api: typeof import("../api/index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let sql: postgres.Sql;
  const actor = "durchschnittssatz";
  let run = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("./documents.ts");
    figures = await import("../umsatzsteuer/vat-figures.ts");
    bank = await import("../bank/index.ts");
    cancellation = await import("./cancellation.ts");
    api = await import("../api/index.ts");
    mcp = await import("../mcp/index.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  /** Firma; `journalAb` 2026: Kz 66 aus dem Journal, sonst aus den Nebenbüchern (Belege je Satz) */
  async function company(kontenrahmen: "SKR03" | "SKR04", versteuerung: "ist" | "soll", options: { kleinunternehmer?: boolean; journalFrom?: number } = {}) {
    await leeren(sql)`truncate document_cancellations, document_settlements, vat_returns, vat_return_submissions, year_closings,
      write_offs, allocations, cash_entries, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries,
      document_amounts, document_splits, documents, contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban,
        versteuerung, kontenrahmen, rechtsform, kleinunternehmer, payment_term_days, journal_ab)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', ${versteuerung}, ${kontenrahmen}, 'einzelunternehmen',
              ${options.kleinunternehmer ?? false}, 14, ${options.journalFrom ?? 2030})`;
  }

  type Amount = { taxRate: number; net: number; tax: number };

  /** Entwurf eines Eingangsbelegs vom Hofladen; gebucht wird im Test */
  async function draft(input: {
    amounts: Amount[];
    averageTaxRateApplies?: boolean;
    date?: string;
    from?: string | null;
    to?: string | null;
    reverseCharge?: "eu" | null;
    currency?: string;
    category?: ExpenseCategory;
  }) {
    run++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 96, run % 251, Math.floor(run / 251)]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `hofladen-${run}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Hofladen Kramer",
        supplierUstId: "",
        invoiceNumber: `2026/${run}`,
        documentDate: input.date ?? "2026-09-15",
        dueDate: null,
        serviceFrom: input.from ?? null,
        serviceTo: input.to ?? null,
        category: input.category ?? "wareneinkauf",
        payment: "bank",
        note: "",
        reverseCharge: input.reverseCharge ?? null,
        currency: input.currency ?? "EUR",
        averageTaxRateApplies: input.averageTaxRateApplies ?? false,
        amounts: input.amounts,
      }),
    );
    return id;
  }

  /** Kz 66 eines Monats aus dem Journal oder den Nebenbüchern, je nach journal_ab */
  const kz66 = async (month: number) => (await figures.computeVatFigures({ year: 2026, month })).kz66;

  const FIREWOOD = { taxRate: 780, net: 25_000, tax: 1_950 };

  async function lastTransaction(date: string, amount: number) {
    const euro = (Math.abs(amount) / 100).toFixed(2).replace(".", ",");
    const [year, monthText, day] = date.split("-");
    const csv =
      `"Girokonto";"DE89 3704 0044 0532 0130 00"\n\n` +
      `"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n` +
      `"${day}.${monthText}.${year!.slice(2)}";"${day}.${monthText}.${year!.slice(2)}";"Gebucht";"Testfirma";"Hofladen Kramer";"Rechnung";"Ausgang";"DE02100100100006820101";"-${euro}";"";"";""\n`;
    await bank.importStatement(actor, { bytes: new TextEncoder().encode(csv), filename: `skonto-${++run}.csv` }, null);
    const [transaction] = await sql`select id from bank_transactions order by created_at desc limit 1`;
    return transaction!.id as string;
  }

  // Skonto (§ 17 Abs. 1 UStG): 2 % von 269,50 € = 5,39 €, davon 0,39 € Vorsteuer zu 7,8 %
  for (const [kontenrahmen, versteuerung, journalFrom] of [
    ["SKR03", "ist", 2026],
    ["SKR04", "soll", 2030],
  ] as const) {
    it(`${kontenrahmen}/${versteuerung}, journal_ab ${journalFrom}: Skonto zu 7,8 % mindert Kz 66 und „Abziehbare Vorsteuer“`, async () => {
      const k = ACCOUNTS_OF[kontenrahmen];
      await company(kontenrahmen, versteuerung, { journalFrom });
      const id = await draft({ amounts: [FIREWOOD], averageTaxRateApplies: true });
      await documents.bookDocument(actor, id);
      const transactionId = await lastTransaction("2026-09-25", 26_411);
      await bank.allocateWithRest(actor, { transactionId, target: { kind: "document", documentId: id }, rest: "skontoErhalten" });
      const [balance] = await sql`select coalesce(sum(debit - credit), 0)::int as balance from journal_lines where account = ${k.custom}`;
      expect(balance!.balance).toBe(1_911);
      expect(await kz66(9)).toBe(1_911);
    }, 60_000);
  }

  it("Storno und Neu erfassen: der neue Entwurf bucht wie der stornierte, mit der Bestätigung § 24", async () => {
    await company("SKR03", "soll", { journalFrom: 2026 });
    const id = await draft({ amounts: [FIREWOOD], averageTaxRateApplies: true });
    await documents.bookDocument(actor, id);
    await cancellation.cancelDocument(actor, id, { reason: "falscher Lieferant" }, "2026-10-05");
    const copy = await cancellation.reenterDocument(actor, id);
    await documents.bookDocument(actor, copy);
    expect((await documents.getDocument(copy))!.document.averageTaxRateApplies).toBe(true);
  }, 60_000);

  it("REST-API: Kleinunternehmer mit 7,8 % ohne Haken meldet keinen Hinweis „Bestätige …“, gebucht wird ohne ihn", async () => {
    await company("SKR04", "ist", { kleinunternehmer: true, journalFrom: 2026 });
    await sql`delete from "user" where id = ${actor}`;
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber')`;
    const id = await draft({ amounts: [FIREWOOD] });
    await mcp.setMcpEnabled(actor, true);
    const token = (await mcp.createMcpToken({ name: "Belege lesen", days: 30, scopes: ["belege:lesen"] }, new Date(), actor)).token;
    const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1/belege/${id}`, { headers: { Authorization: `Bearer ${token}` } }));
    const json = (await response.json()) as { issues: string[] };
    expect(response.status).toBe(200);
    expect(json.issues.filter((text) => text.includes("Durchschnittssatz"))).toEqual([]);
    await documents.bookDocument(actor, id);
  }, 60_000);
});

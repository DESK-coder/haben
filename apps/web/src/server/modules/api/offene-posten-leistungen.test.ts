import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";

/*
 * GET /offene-posten bei einer GmbH mit Anzahlung (#297): Eine erbrachte, noch nicht wieder abgerechnete Leistung
 * (Schlussrechnung storniert, Ersatz steht aus) steckt in der Summe der Forderungen und muss deshalb auch in der
 * Liste und in der Anzahl stehen. Erfundene Daten, Beträge von Hand gerechnet.
 */

describe.skipIf(!testDatabaseUrl)("REST-API GET /offene-posten mit nicht abgerechneter Leistung (Postgres, #297)", () => {
  let sql: postgres.Sql;
  let api: typeof import("./index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let invoices: typeof import("../rechnungen/index.ts");
  let bank: typeof import("../bank/index.ts");
  let schemas: typeof import("./uebersicht.ts");
  let contactId: string;
  const actor = "offene-posten-leistungen-test";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'leistungen@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
    invoices = await import("../rechnungen/index.ts");
    bank = await import("../bank/index.ts");
    schemas = await import("./uebersicht.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    mcpServer.resetRateLimitForTests();
    await leeren(
      sql,
    )`truncate mcp_calls, mcp_tokens, seals, audit_log, company, documents, invoices, invoice_number_counters, contacts, journal_entries, bank_accounts, cash_entries cascade`;
    await sql`insert into company (id,name,strasse,plz,ort,email,telefon,steuernummer,bundesland,iban,kontenrahmen,versteuerung,rechtsform)
      values (1,'Muster GmbH','Musterstraße 1','93047','Regensburg','rechnung@example.com','0941 1','198/113/10010','BY',
        'DE89370400440532013000','SKR03','soll','gmbh')`;
    await mcp.setMcpEnabled(actor, true);
    const contacts = await import("../stammdaten/index.ts");
    contactId = (
      await contacts.createContact(actor, {
        kundennummer: "",
        name: "Musterkunde GmbH",
        strasse: "Hafenstraße 5",
        plz: "20457",
        ort: "Hamburg",
        land: "DE",
        email: "rechnung@example.org",
        ustId: "",
        iban: "",
        leitwegId: "",
        defaultFormat: null,
      })
    ).id;
  }, 30_000);

  it("führt die erbrachte, noch nicht abgerechnete Leistung in Liste und Anzahl, passend zur Summe", async () => {
    // Anzahlung 357,00 € brutto, davon 119,00 € bezahlt: 238,00 € offen
    const anzahlung = await invoices.finalizeInvoice(
      actor,
      (
        await invoices.createDraft(actor, {
          contactId,
          issueDate: "2025-12-01",
          serviceFrom: null,
          serviceTo: null,
          paymentTermDays: 14,
          format: "zugferd",
          note: "",
          variant: "abschlag",
          advanceType: "anzahlung",
          lines: [{ description: "Anzahlung vor Leistung", quantity: 1000, unit: "Psch.", unitPrice: 30_000, taxRate: 1900 }],
        })
      ).id,
      kleinunternehmerStand,
    );
    await bank.createCashInvoiceEntry(actor, { invoiceId: anzahlung.id, date: "2025-12-12", amount: 11_900 }, "2026-04-20");
    // Schlussrechnung 1.190,00 € brutto abzüglich 357,00 € Anzahlung = 833,00 €, davon 100,00 € bezahlt, dann storniert:
    // 733,00 € Leistung sind erbracht und nicht mehr abgerechnet
    const schluss = await invoices.finalizeInvoice(
      actor,
      (
        await invoices.createDraft(actor, {
          contactId,
          issueDate: "2026-01-20",
          serviceFrom: "2026-01-20",
          serviceTo: null,
          paymentTermDays: 14,
          format: "zugferd",
          note: "",
          variant: "schluss",
          deducts: [anzahlung.id],
          lines: [{ description: "Gesamtleistung", quantity: 1000, unit: "Psch.", unitPrice: 100_000, taxRate: 1900 }],
        })
      ).id,
      kleinunternehmerStand,
    );
    await bank.createCashInvoiceEntry(actor, { invoiceId: schluss.id, date: "2026-01-25", amount: 10_000 }, "2026-04-20");
    await invoices.cancelInvoice(actor, schluss.id, "2026-02-12");

    const { token } = await mcp.createMcpToken({ name: "Auftragssoftware", days: 30, scopes: ["uebersicht:lesen"] }, new Date(), actor);
    const response = await api.handleApiRequest(new Request("http://localhost:3000/api/v1/offene-posten", { headers: { Authorization: `Bearer ${token}` } }));
    expect(response.status).toBe(200);
    const posten = schemas.openItemsSchema.parse(await response.json());

    expect(posten.receivables.data.map((p) => ({ id: p.id, dueDate: p.dueDate, open: p.open, late: p.daysOverdue > 0 }))).toEqual([
      { id: anzahlung.id, dueDate: "2025-12-15", open: 23_800, late: true },
      { id: schluss.id, dueDate: "2026-02-03", open: 73_300, late: true },
    ]);
    // 238,00 € + 733,00 € = 971,00 €: Summe, Anzahl und Liste nennen dieselben Posten
    expect(posten.receivables).toMatchObject({ sum: 97_100, overdueSum: 97_100, total: 2 });
    expect(posten.receivables.data.reduce((s, p) => s + p.open, 0)).toBe(posten.receivables.sum);
  });
});

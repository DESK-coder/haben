import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../test-db.ts";

vi.mock("@tanstack/react-start", async (orig) => {
  const chain = {
    middleware: () => chain,
    validator: () => chain,
    inputValidator: () => chain,
    server: () => chain,
    client: () => chain,
    handler: (h: unknown) => h,
  };
  return { ...(await orig<object>()), createServerFn: () => chain };
});

// biome-ignore lint/suspicious/noExplicitAny: Stichproben
type Fn = (a: { data: unknown; context: unknown }) => Promise<any>;
const context = { user: { id: "vertrieb-user", role: "vertrieb", name: "V" } };

describe.skipIf(!testDatabaseUrl)("„vertrieb“ sieht keine IBAN des Kunden (#607)", () => {
  let sql: postgres.Sql;
  let invoices: typeof import("../modules/rechnungen/index.ts");
  let contactId: string;
  beforeAll(async () => {
    sql = await setupTestDb();
    invoices = await import("../modules/rechnungen/index.ts");
    const contacts = await import("../modules/stammdaten/contacts.ts");
    await leeren(
      sql,
    )`truncate invoice_attachments, journal_lines, journal_entries, invoice_taxes, invoice_lines, invoices, invoice_number_counters, contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen, payment_term_days)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'r@example.com', '+49 941 1', '198/113/10010', 'DE123456789', 'BY', 'DE89370400440532013000', 'soll', 'SKR03', 14)`;
    contactId = (
      await contacts.createContact("test-user", {
        kundennummer: "10001",
        name: "Nordwerk GmbH",
        strasse: "Hafenstraße 5",
        plz: "20457",
        ort: "Hamburg",
        land: "DE",
        email: "a@nordwerk.example",
        ustId: "",
        iban: "DE02120300000000202051",
        leitwegId: "",
        defaultFormat: null,
      })
    ).id;
  }, 120_000);
  afterAll(async () => void (await sql?.end()));

  const entwurf = () =>
    invoices.createDraft("test-user", {
      contactId,
      issueDate: "2026-09-01",
      serviceFrom: null,
      serviceTo: null,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      skonto: [],
      lines: [{ description: "Beratung", quantity: 1000, unit: "Psch.", unitPrice: 10_000, taxRate: 1900 }],
    });

  it("die Detailansicht eines Rechnungsentwurfs liefert „vertrieb“ keine IBAN des Kunden", async () => {
    const fns = await import("./invoices.ts");
    const detail = await (fns.getInvoiceDetail as unknown as Fn)({ data: (await entwurf()).id, context });
    expect(detail.contact.iban).toBeNull();
  }, 60_000);

  it("die Detailansicht eines Angebots liefert „vertrieb“ keine IBAN des Kunden", async () => {
    const quotes = await import("./quotes.ts");
    const draft = (await (quotes.getNewQuote as unknown as Fn)({ data: undefined, context })).draft;
    const saved = await (quotes.saveQuoteDraft as unknown as Fn)({
      data: { id: null, draft: { ...draft, contactId, lines: [{ description: "X", quantity: 1000, unit: "Psch.", unitPrice: 100, taxRate: 1900 }] } },
      context,
    });
    const detail = await (quotes.getQuoteDetail as unknown as Fn)({ data: saved.id, context });
    expect(detail.contact.iban).toBeNull();
  }, 60_000);
});

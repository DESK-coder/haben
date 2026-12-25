import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../test-db.ts";
import { kleinunternehmerStand } from "../modules/auswertungen/test-umsatz-stand.ts";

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

describe.skipIf(!testDatabaseUrl)("„vertrieb“ hängt nichts an eine festgeschriebene Rechnung (#607)", () => {
  let sql: postgres.Sql;
  beforeAll(async () => {
    sql = await setupTestDb();
  }, 120_000);
  afterAll(async () => void (await sql?.end()));

  it("Festschreiben während eines Uploads mit mehreren Dateien: nichts wird nachgereicht", async () => {
    const invoices = await import("../modules/rechnungen/index.ts");
    const contacts = await import("../modules/stammdaten/contacts.ts");
    const fns = await import("./invoice-attachments.ts");
    await leeren(sql)`truncate invoice_taxes, invoice_lines, invoices, invoice_number_counters, contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen, payment_term_days)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'r@example.com', '+49 941 1', '198/113/10010', 'DE123456789', 'BY', 'DE89370400440532013000', 'soll', 'SKR03', 14)`;
    const contactId = (
      await contacts.createContact("inhaber", {
        kundennummer: "10001",
        name: "Nordwerk GmbH",
        strasse: "Hafenstraße 5",
        plz: "20457",
        ort: "Hamburg",
        land: "DE",
        email: "a@n.example",
        ustId: "",
        iban: "",
        leitwegId: "",
        defaultFormat: null,
      })
    ).id;
    const draft = await invoices.createDraft("inhaber", {
      contactId,
      issueDate: "2026-09-01",
      serviceFrom: null,
      serviceTo: null,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      skonto: [],
      lines: [{ description: "Beratung", quantity: 1000, unit: "Psch.", unitPrice: 10000, taxRate: 1900 }],
    });
    const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4\n% ${text}\n%%EOF`);
    const datei = (name: string, vorher?: () => Promise<unknown>) => ({
      name,
      size: 100,
      arrayBuffer: async () => {
        await vorher?.();
        return pdf(name).buffer;
      },
    });
    // Der Inhaber schreibt fest, während die zweite Datei gelesen wird
    const files = [datei("a.pdf"), datei("fremd.pdf", () => invoices.finalizeInvoice("inhaber", draft.id, kleinunternehmerStand))];
    await (fns.uploadInvoiceAttachments as unknown as (a: unknown) => Promise<unknown>)({
      data: { kind: "rechnung", ownerId: draft.id, files },
      context: { user: { id: "vertrieb-user", role: "vertrieb" } },
    });
    const [row] = await sql`select count(*)::int as n from invoice_post_attachments where invoice_id = ${draft.id}`;
    expect(row!.n).toBe(0);
  }, 120_000);
});

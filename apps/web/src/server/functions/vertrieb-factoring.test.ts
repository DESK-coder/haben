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

describe.skipIf(!testDatabaseUrl)("Abweichender Zahlungsempfänger und „vertrieb“ (#607)", () => {
  let sql: postgres.Sql;
  beforeAll(async () => {
    sql = await setupTestDb();
  }, 120_000);
  afterAll(async () => void (await sql?.end()));

  it("„vertrieb“ setzt und entfernt ihn nicht", async () => {
    const contacts = await import("../modules/stammdaten/contacts.ts");
    const fns = await import("./invoices.ts");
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
    const { draftSchema } = await import("../modules/rechnungen/draft-schema.ts");
    const draft = draftSchema.parse({
      contactId,
      issueDate: "2026-09-01",
      serviceFrom: null,
      serviceTo: null,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      skonto: [],
      lines: [{ description: "Beratung", quantity: 1000, unit: "Psch.", unitPrice: 10000, taxRate: 1900 }],
      factoring: { name: "Fremd", iban: "DE02120300000000202051", notice: "Zahlung nur an Fremd." },
    });
    const speichern = (role: string, id: string | null, eingabe: typeof draft) =>
      (fns.saveInvoiceDraft as unknown as (a: unknown) => Promise<{ id: string }>)({
        data: { id, draft: eingabe },
        context: { user: { id: `${role}-user`, role } },
      });
    const gespeichert = async (id: string) => (await sql`select factoring from invoices where id = ${id}`)[0]!.factoring;

    const neu = await speichern("vertrieb", null, draft);
    expect(await gespeichert(neu.id)).toBeNull();

    const vomInhaber = await speichern("inhaber", null, draft);
    await speichern("vertrieb", vomInhaber.id, { ...draft, factoring: null });
    expect(await gespeichert(vomInhaber.id)).toMatchObject({ iban: "DE02120300000000202051" });
    await speichern("vertrieb", vomInhaber.id, { ...draft, factoring: { name: "Anders", iban: "DE89370400440532013000", notice: "x" } });
    expect(await gespeichert(vomInhaber.id)).toMatchObject({ name: "Fremd" });
  }, 120_000);
});

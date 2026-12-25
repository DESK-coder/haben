import { buildEInvoice } from "@haben/dokumente";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sampleDocument } from "../../../../../../packages/dokumente/src/samples.ts";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";

/*
 * Viele Programme schreiben auch Gutschriften als E-Rechnung vom Typ 380; dann nennt erst die Angabe `art: "gutschrift"` die
 * Belegart (#3744). Maßstab ist dieselbe Datei als Typ 389: Beides ist eine Gutschrift des Kunden.
 */
describe.skipIf(!testDatabaseUrl)("E-Rechnung vom Typ 380 mit art: gutschrift wie Typ 389 (Postgres, #3744)", () => {
  let rechnungen: typeof import("./index.ts");
  let fremd: typeof import("./fremdrechnung.ts");
  let sql: postgres.Sql;
  const actor = "test:gutschrift";
  const kunde = { name: "Printshop Nord GmbH", strasse: "Hafenweg 3", plz: "20457", ort: "Hamburg", land: "DE" };
  let pdf: Uint8Array;

  beforeAll(async () => {
    sql = await setupTestDb();
    rechnungen = await import("./index.ts");
    fremd = await import("./fremdrechnung.ts");
    const lines = [{ description: "Provision", quantity: 1000, unit: "Psch." as const, unitPrice: 10_000, taxRate: 1900 as const }];
    // Schon bezahlt: Die E-Rechnung nennt keine Fälligkeit (BT-9), wie bei Gutschriften üblich (docs/rechnungen.md, Erhaltene Gutschrift)
    const doc = { ...sampleDocument({ number: "GS-2026-12", buyer: kunde, lines }), paidPayment: { paidVia: "PayPal", paidOn: "2026-10-02" } };
    pdf = (await buildEInvoice(doc)).pdf;
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate seals, audit_log, company, invoices, invoice_number_counters, contacts, journal_entries cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, kontenrahmen, versteuerung)
      values (1, 'Erika Mustermann', 'Lindenstraße 12', '10969', 'Berlin', 'rechnung@mustermann.example', '+49 30 1234567', '13/345/67890',
              'DE123456789', 'BE', 'DE89370400440532013000', 'SKR03', 'soll')`;
    await sql`insert into contacts (name, is_customer, strasse, plz, ort) values ('Printshop Nord GmbH', true, 'Hafenweg 3', '20457', 'Hamburg')`;
  });

  const datei = () => ({ bytes: pdf, filename: "GS-2026-12.pdf", mimeType: "application/pdf" });
  async function vorschlag(typeCode: "380" | "381" | "389", angaben: Record<string, unknown> = { art: "gutschrift" }) {
    const read = await fremd.readForeignFile(datei());
    if (!read || read === "unlesbar") throw new Error("keine E-Rechnung");
    expect(read.invoice).toMatchObject({ typeCode: "380" });
    return fremd.proposalOfRead({ ...read, invoice: { ...read.invoice, typeCode, isCreditNote: typeCode === "381" } }, angaben);
  }

  it("ohne Fälligkeit in der Datei gilt das Gutschriftdatum, kein erfundenes Zahlungsziel", async () => {
    const typ389 = await vorschlag("389");
    expect(typ389).toMatchObject({ art: "gutschrift", dueDate: typ389.issueDate });
    const typ380 = await vorschlag("380");
    expect(typ380.art).toBe("gutschrift");
    expect(typ380.dueDate).toBe(typ389.dueDate);
  });

  it("der Vorschlag, wie er ist, übernommen: fällig am Gutschriftdatum", async () => {
    const p = await vorschlag("380");
    const angaben = { ...p, contactId: p.contactId! };
    const { id } = await rechnungen.adoptForeignInvoiceFile(actor, angaben as never, datei(), kleinunternehmerStand);
    const [row] = await sql`select document_type, issue_date::text, due_date::text, payment_term_days from invoices where id = ${id}`;
    expect(row).toEqual({ document_type: "gutschrift", issue_date: p.issueDate, due_date: p.issueDate, payment_term_days: 0 });
  });

  // Den Haken setzt der Nutzer auch erst im Formular; ein Hinweis mit „Rechnung“ darüber passte dann nicht mehr
  it("andere USt-IdNr. des Verkäufers: Der Hinweis über dem Formular passt zu beiden Belegarten", async () => {
    await sql`update company set ust_id = 'DE999999999'`;
    for (const p of [await vorschlag("389"), await vorschlag("380"), await vorschlag("380", {})]) {
      expect(p.warnings.join()).toContain("in den Firmendaten steht eine andere. Gehört sie wirklich zu deiner Firma?");
      expect(p.warnings.join()).not.toMatch(/(?<!E-)Rechnung|Gutschrift/);
    }
  });

  it("ohne die Angabe entscheidet der Typ der Datei, und eine Minderung (Typ 381) macht die Angabe nicht zur Gutschrift", async () => {
    expect((await vorschlag("380", {})).art).toBe("rechnung");
    expect((await vorschlag("389", { art: "rechnung" })).art).toBe("gutschrift");
    expect((await vorschlag("381")).art).toBe("rechnung");
  });

  it("weicht das Datum ab, nennt der Hinweis das Gutschriftdatum", async () => {
    expect((await vorschlag("380", { art: "gutschrift", issueDate: "2026-01-31" })).warnings.join()).toContain("Die REST-API nennt Gutschriftdatum 31.01.2026");
  });
});

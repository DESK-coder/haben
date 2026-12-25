import { buildEInvoice } from "@haben/dokumente";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sampleDocument } from "../../../../../../packages/dokumente/src/samples.ts";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";

/*
 * Steht ein Eintrag unter „Zu übernehmen“ als Gutschrift, darf „Alle eindeutigen übernehmen“ ihn nicht als
 * Rechnung festschreiben. Die Belegart ist danach versiegelt und lässt sich nicht mehr nachtragen (#3744).
 */
describe.skipIf(!testDatabaseUrl)("Eingelieferte Gutschrift und „Alle eindeutigen übernehmen“ (Postgres, #3744)", () => {
  let belege: typeof import("./index.ts");
  let ausgang: typeof import("./inbox-ausgang.ts");
  let contacts: typeof import("../stammdaten/contacts.ts");
  let sql: postgres.Sql;
  const actor = "test:gutschrift";
  const kunde = { name: "Printshop Nord GmbH", strasse: "Hafenweg 3", plz: "20457", ort: "Hamburg", land: "DE" };
  let pdf: Uint8Array;

  beforeAll(async () => {
    sql = await setupTestDb();
    belege = await import("./index.ts");
    ausgang = await import("./inbox-ausgang.ts");
    contacts = await import("../stammdaten/contacts.ts");
    // ZUGFeRD mit Typcode 380 (gewöhnliche Rechnung) statt 389: Der Aussteller hat das Gutschriftverfahren nicht gekennzeichnet
    const lines = [{ description: "Provision", quantity: 1000, unit: "Psch." as const, unitPrice: 10_000, taxRate: 1900 as const }];
    pdf = (await buildEInvoice(sampleDocument({ number: "GS-2026-12", buyer: kunde, lines }))).pdf;
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate inbox_outgoing, documents, write_offs, allocations, journal_lines, journal_entries, invoice_lines, invoices,
      invoice_number_counters, contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen)
      values (1, 'Erika Mustermann', 'Lindenstraße 12', '10969', 'Berlin', 'rechnung@mustermann.example', '+49 30 1234567', '13/345/67890',
              'DE123456789', 'BE', 'DE89370400440532013000', 'soll', 'SKR03')`;
    await contacts.createContact(actor, { kundennummer: "", ...kunde, email: "", ustId: "", iban: "", leitwegId: "", defaultFormat: null });
  });

  it.each(["api", "beleg"] as const)("Herkunft %s: in der Liste Gutschrift, also nicht ungefragt als Rechnung festgeschrieben", async (herkunft) => {
    const datei = { bytes: pdf, filename: "GS-2026-12.pdf" };
    const angaben = { art: "gutschrift" };
    const { row } =
      herkunft === "api"
        ? await ausgang.einliefernAusgang(actor, datei, { tokenName: "Provisionsportal", angaben })
        : await ausgang.einliefernAusBeleg(actor, datei, { sender: "Printshop Nord GmbH", angaben });
    expect(ausgang.documentTypeOf(row)).toBe("gutschrift");
    await belege.eindeutigeUebernehmen(actor, [row.id], kleinunternehmerStand);
    const alsRechnung = await sql`select number, status, document_type from invoices where document_type is null`;
    expect(alsRechnung.map((r) => ({ ...r }))).toEqual([]);
  });
});

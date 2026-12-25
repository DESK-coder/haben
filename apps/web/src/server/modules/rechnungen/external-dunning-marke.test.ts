import { DUNNING_TEXTS } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";

/*
 * Mahnung über die REST-API (#3562) mit den Texten des Markenprofils der Rechnung (#245), wie das Formular unter Mahnwesen
 * sie vorschlägt (markenprofil-texte.test.ts). Alle Daten sind erfunden.
 */
describe.skipIf(!testDatabaseUrl)("Mahnung über die REST-API je Markenprofil (Postgres, #245, #3562)", () => {
  let sql: postgres.Sql;
  let rechnungen: typeof import("./index.ts");
  let stammdaten: typeof import("../stammdaten/index.ts");
  const actor = "test-user";
  const HEUTE = "2026-10-15";
  let studio: string;

  beforeAll(async () => {
    sql = await setupTestDb();
    rechnungen = await import("./index.ts");
    stammdaten = await import("../stammdaten/index.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate dunnings, text_blocks, journal_lines, journal_entries, invoice_lines, invoices,
      invoice_number_counters, contact_versions, contacts, letterhead_profiles, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, bic, bank)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', 'COBADEFFXXX', 'Commerzbank')`;
    studio = await stammdaten.markenprofilAnlegen(actor, { name: "Studio", brand: "Muster Studio", email: "", phone: "", website: "", bankverbindungId: null });
    const text = { name: "Erinnerung", kind: "kopf" as const, contactId: null, standardFuer: "mahnstufe_1" as const };
    await stammdaten.createTextBlock(actor, { ...text, text: "Erinnerung vom Studio", letterheadProfileId: studio });
  });

  async function einleitung(letterheadProfileId: string | null) {
    const kunde = { kundennummer: "", name: "Nordwerk Software GmbH", strasse: "Hafenstraße 5", plz: "20457", ort: "Hamburg", land: "DE" };
    const kontakt = { ...kunde, email: "kunde@example.com", ustId: "", iban: "", leitwegId: "", defaultFormat: null };
    const eingabe = rechnungen.draftSchema.parse({
      contactId: (await stammdaten.createContact(actor, kontakt)).id,
      letterheadProfileId,
      issueDate: "2026-09-01",
      serviceFrom: "2026-09-01",
      serviceTo: null,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      lines: [{ description: "Gestaltung", quantity: 1000, unit: "Psch.", unitPrice: 100_000, taxRate: 1900 }],
    });
    const { invoice } = await rechnungen.createDraftForReference(actor, eingabe, { externalSource: "abo", externalId: crypto.randomUUID() });
    await rechnungen.finalizeInvoice(actor, invoice.id, kleinunternehmerStand);
    const stufe = { source: "abo", today: HEUTE, level: 1 as const, senden: false, flatFee: false, interest: null, eingangOffen: async () => false };
    expect(await rechnungen.dunExternalInvoice(actor, invoice.id, stufe)).toMatchObject({ ok: true, created: true });
    return (await sql`select intro from dunnings where invoice_id = ${invoice.id}`)[0]!.intro;
  }

  it("nimmt die Einleitung der Marke der Rechnung, ohne Marke die Vorgabe", async () => {
    expect(await einleitung(studio)).toBe("Erinnerung vom Studio");
    expect(await einleitung(null)).toBe(DUNNING_TEXTS[1].intro);
  });
});

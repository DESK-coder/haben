import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LeseAnfrage } from "../../lese-route.ts";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";

/* Wege, auf denen die Belegart einer übernommenen Gutschrift bis in PDF, Dateiname, Vorschau und Meldungen kommt (#3744) */
const seen = vi.hoisted(() => ({ invoice: [] as unknown[], dunning: [] as unknown[] }));

vi.mock("@haben/dokumente", async (importOriginal) => {
  const original = await importOriginal<typeof import("@haben/dokumente")>();
  return {
    ...original,
    renderInvoiceDraftPdf: (doc: Parameters<typeof original.renderInvoiceDraftPdf>[0]) => {
      seen.invoice.push(doc);
      return original.renderInvoiceDraftPdf(doc);
    },
    buildDunningPdf: (doc: Parameters<typeof original.buildDunningPdf>[0]) => {
      seen.dunning.push(doc);
      return original.buildDunningPdf(doc);
    },
  };
});
vi.mock("../../rollen.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../rollen.ts")>()),
  pruefeZugriff: async () => ({ role: "inhaber" }),
}));

describe.skipIf(!testDatabaseUrl)("Belegart der übernommenen Gutschrift wird weitergereicht (Postgres, #3744)", () => {
  let rechnungen: typeof import("./index.ts");
  let mahnung: typeof import("./dunning.ts");
  let entwuerfe: typeof import("./draft-pdf.ts");
  let vorschau: typeof import("./document-preview.ts");
  let contacts: typeof import("../stammdaten/contacts.ts");
  let bank: typeof import("../bank/index.ts");
  let sql: postgres.Sql;
  const actor = "test:gutschrift";
  const HEUTE = "2026-11-20";
  let contactId: string;

  beforeAll(async () => {
    sql = await setupTestDb();
    rechnungen = await import("./index.ts");
    mahnung = await import("./dunning.ts");
    entwuerfe = await import("./draft-pdf.ts");
    vorschau = await import("./document-preview.ts");
    contacts = await import("../stammdaten/contacts.ts");
    bank = await import("../bank/index.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    seen.invoice.length = 0;
    seen.dunning.length = 0;
    await leeren(sql)`truncate seals, audit_log, mail_log, mail_settings, dunnings, company, year_closings, invoice_settlements, invoices,
      invoice_number_counters, contacts, journal_entries, write_offs, allocations, cash_entries cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, kontenrahmen, versteuerung)
      values (1, 'Erika Mustermann', 'Lindenstraße 12', '10969', 'Berlin', 'rechnung@mustermann.example', '+49 30 1234567', '13/345/67890',
              'DE123456789', 'BE', 'DE89370400440532013000', 'SKR03', 'ist')`;
    const kunde = { kundennummer: "", name: "Printshop Nord GmbH", strasse: "Hafenweg 3", plz: "20457", ort: "Hamburg", land: "DE", email: "k@example.com" };
    contactId = (await contacts.createContact(actor, { ...kunde, ustId: "", iban: "", leitwegId: "", defaultFormat: null })).id;
  });

  const NUMMERN = { gutschrift: "GS-2026-12", rechnung: "SHOP-1042" } as const;
  type Art = keyof typeof NUMMERN;
  const ARTEN = [
    ["gutschrift", "Gutschrift"],
    ["rechnung", "Rechnung"],
  ] as const;

  async function uebernehmen(art: Art, over: Record<string, unknown> = {}) {
    const angaben = {
      art,
      number: NUMMERN[art],
      issueDate: "2026-10-02",
      dueDate: "2026-10-16",
      contactId,
      taxes: [{ rate: 1900, net: 10_000, tax: 1_900 }],
      ...over,
    };
    return (await rechnungen.adoptForeignInvoice(actor, angaben as never, new TextEncoder().encode(`%PDF-1.7\n% ${art}\n`), kleinunternehmerStand)).id;
  }

  it.each(ARTEN)("Mahn-PDF zu %s", async (art, wort) => {
    const invoiceId = await uebernehmen(art);
    const { intro, closing } = (await mahnung.dunningDraft(invoiceId, HEUTE))!.texts[1];
    await mahnung.createDunning(actor, { invoiceId, level: 1, dueDate: "2026-12-04", fee: 0, flatFee: false, interest: null, intro, closing }, HEUTE);
    const { dunningPdfData } = await import("../../../../../../packages/dokumente/src/dunning.ts");
    expect(dunningPdfData(seen.dunning.at(-1) as Parameters<typeof dunningPdfData>[0]).docTitle).toBe(`Zahlungserinnerung zur ${wort} ${NUMMERN[art]}`);
  });

  it.each(ARTEN)("Download einer %s", async (art, wort) => {
    // PDF ohne erzeugtes Original: Name aus Belegart, Nummer und Betrieb
    const id = await uebernehmen(art);
    const route = await import("../../../routes/api/rechnung/$id.$datei.ts");
    const { handlers } = route.Route.options.server as { handlers: { GET: (args: LeseAnfrage<"id" | "datei">) => Promise<Response> } };
    const response = await handlers.GET({ request: new Request(`http://localhost/api/rechnung/${id}/pdf?download`), params: { id, datei: "pdf" } });
    expect(response.headers.get("Content-Disposition")).toContain(`${wort}-${NUMMERN[art]}-Erika-Mustermann.pdf`);
  });

  it("Entwurfs-PDF einer Korrektur nennt die Gutschrift als Bezug", async () => {
    const korrektur = await rechnungen.createCorrection(actor, await uebernehmen("gutschrift"), "2026-10-20");
    await entwuerfe.invoiceDraftPdf(korrektur.id);
    expect(seen.invoice.at(-1)).toMatchObject({ kind: "korrektur", corrects: { number: "GS-2026-12", documentType: "gutschrift" } });
  });

  it("Vorschau im Editor einer Korrektur: „zur Gutschrift“", async () => {
    const eingabe = (documentType: "gutschrift" | null) =>
      vorschau.documentPreviewSchema.parse({
        kind: "korrektur",
        number: "2026-002",
        issueDate: "2026-10-20",
        dueDate: "2026-10-20",
        validUntil: null,
        serviceFrom: null,
        serviceTo: null,
        paymentTermDays: 0,
        contactId,
        buyerOrderReference: "",
        sellerOrderReference: "",
        despatchAdviceReference: "",
        lines: [{ description: "Provision", itemNumber: "", quantity: 1000, unit: "Psch.", unitPrice: -5000, taxRate: 1900 }],
        discount: null,
        plan: [],
        intro: "",
        note: "",
        taxTreatment: "regulaer",
        exemptionReason: "",
        priceMode: "netto",
        language: "de",
        variant: null,
        corrects: { number: "GS-2026-12", issueDate: "2026-10-02", documentType },
        currency: "EUR",
        skonto: [],
        sepaMandateId: null,
        design: {},
      });
    const text = async (art: "gutschrift" | null) => (await vorschau.documentPreview(eingabe(art))).text.flatMap((teil) => teil.lines).join("\n");
    expect(await text("gutschrift")).toContain("zur Gutschrift GS-2026-12 vom 02.10.2026");
    expect(await text(null)).toContain("zur Rechnung GS-2026-12 vom 02.10.2026");
  });

  it.each(ARTEN)("Meldung zur Umsatzgrenze bei %s", async (art, wort) => {
    await sql`update company set kleinunternehmer = true where id = 1`;
    const jahr = new Date().getFullYear();
    const ueberGrenze = {
      issueDate: `${jahr}-01-10`,
      dueDate: `${jahr}-01-24`,
      taxTreatment: "kleinunternehmer",
      exemptionReason: "Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.",
      taxes: [{ rate: 0, net: 12_000_000, tax: 0 }],
    };
    await expect(uebernehmen(art, ueberGrenze)).rejects.toThrow(`Bei Zahlung dieser ${wort} könnte die Kleinunternehmergrenze überschritten werden.`);
  });

  it.each(ARTEN)("Korrektur, die die ganze %s aufhebt", async (art, wort) => {
    const korrektur = await rechnungen.createCorrection(actor, await uebernehmen(art), "2026-10-20");
    await expect(rechnungen.finalizeInvoice(actor, korrektur.id, kleinunternehmerStand)).rejects.toThrow(
      `Diese Korrektur hebt die ganze ${wort} auf. Das ist ein Storno: storniere die ${wort}`,
    );
  });

  it.each(ARTEN)("zweites Storno einer %s", async (art, wort) => {
    const id = await uebernehmen(art);
    await rechnungen.cancelInvoice(actor, id, "2026-10-20");
    await expect(rechnungen.cancelInvoice(actor, id, "2026-10-20")).rejects.toThrow(`Die ${wort} ${NUMMERN[art]} ist bereits storniert`);
  });

  it.each(ARTEN)("Storno einer teilweise ausgebuchten %s", async (art, wort) => {
    const id = await uebernehmen(art);
    await bank.writeOff(actor, { kind: "forderungsausfall", invoiceId: id, date: "2026-11-10" });
    await expect(rechnungen.cancelInvoice(actor, id, "2026-11-12")).rejects.toThrow(`Die ${wort} ist teilweise ausgebucht`);
  });

  it.each(ARTEN)("Meldungen der Mahnung zu %s: nicht fällig, frühere Stufe, nichts offen", async (art, wort) => {
    const invoiceId = await uebernehmen(art);
    const { intro, closing } = (await mahnung.dunningDraft(invoiceId, HEUTE))!.texts[1];
    const eingabe = { invoiceId, dueDate: "2026-12-04", fee: 0, flatFee: false, interest: null, intro, closing };
    await expect(mahnung.createDunning(actor, { ...eingabe, level: 1 }, "2026-10-10")).rejects.toThrow(`Die ${wort} ist noch nicht fällig.`);
    await mahnung.createDunning(actor, { ...eingabe, level: 2 }, HEUTE);
    await expect(mahnung.createDunning(actor, { ...eingabe, level: 1 }, HEUTE)).rejects.toThrow(`Die ${wort} ist schon mit`);
    await bank.writeOff(actor, { kind: "forderungsausfall", invoiceId, date: HEUTE });
    await expect(mahnung.dunningDraft(invoiceId, HEUTE)).rejects.toThrow(`Für diese ${wort} ist nichts offen.`);
  });

  it.each(ARTEN)("nachgebildete Position einer %s", async (art, wort) => {
    const zeilen = await sql`select description from invoice_lines where invoice_id = ${await uebernehmen(art)}`;
    expect(zeilen.map((z) => z.description)).toEqual([`${wort} ${NUMMERN[art]}`]);
  });
});

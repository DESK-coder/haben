import type { EuerAusJournal } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import type { EuerBeitraege } from "./euer-journal-buchungen.ts";
import { kleinunternehmerStand } from "./test-umsatz-stand.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/*
 * Der Sammler der BWA in euerAusJournal (#1380) ist rein additiv: Mit und ohne Sammler rechnet die EÜR gleich, und er meldet je
 * Buchung deren eigene ID mit der Rechnung bzw. dem Beleg, den sie ausgleicht, auch bei Ausbuchung und Kasse; die Konten je Betrag
 * (#1635) ergeben je Buchung genau ihre Beträge. Alle Daten erfunden.
 */

function dkbCsv(rows: string[][]) {
  const header = `"Girokonto";"DE12 1203 0000 1234 5678 90"\n""\n`;
  const columns = `"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n`;
  return new TextEncoder().encode(`${header + columns + rows.map((r) => r.map((c) => `"${c}"`).join(";")).join("\n")}\n`);
}
const umsatz = (date: string, purpose: string, amount: string) => [
  date,
  date,
  "Gebucht",
  "Nordwerk",
  "Testfirma",
  purpose,
  "Umsatz",
  "DE02100100100006820101",
  amount,
  "",
  "",
  "",
];

describe.skipIf(!testDatabaseUrl)("Sammler der BWA in euerAusJournal (Postgres, #1380)", () => {
  let sql: postgres.Sql;
  let bank: typeof import("../bank/index.ts");
  let cashInvoice: typeof import("../bank/cash-invoice.ts");
  let invoices: typeof import("../rechnungen/index.ts");
  let contacts: typeof import("../stammdaten/contacts.ts");
  let documents: typeof import("../belege/documents.ts");
  let euerJournal: typeof import("./euer-journal.ts");
  const actor = "test-user";
  let contactId: string;
  let docSeq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("../bank/index.ts");
    cashInvoice = await import("../bank/cash-invoice.ts");
    invoices = await import("../rechnungen/index.ts");
    contacts = await import("../stammdaten/contacts.ts");
    documents = await import("../belege/documents.ts");
    euerJournal = await import("./euer-journal.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function reset(kontenrahmen: "SKR03" | "SKR04", versteuerung: "ist" | "soll" = "ist") {
    await leeren(sql)`truncate document_settlements, asset_depreciations, assets, pauschalen, allocations, bank_transactions, bank_imports, bank_accounts,
      cash_entries, write_offs, journal_lines, journal_entries, document_splits, document_amounts, documents, invoice_lines, invoices, invoice_number_counters,
      contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', ${versteuerung}, ${kontenrahmen})`;
    contactId = (
      await contacts.createContact(actor, {
        kundennummer: "",
        name: "Nordwerk Software GmbH",
        strasse: "Hafenstraße 5",
        plz: "20457",
        ort: "Hamburg",
        land: "DE",
        email: "a@b.example",
        ustId: "",
        iban: "",
        leitwegId: "",
        defaultFormat: null,
      })
    ).id;
  }

  async function invoice(issueDate: string, net: number) {
    const draft = await invoices.createDraft(actor, {
      contactId,
      issueDate,
      serviceFrom: null,
      serviceTo: null,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      lines: [{ description: "Leistung", quantity: 1000, unit: "Psch." as const, unitPrice: net, taxRate: 1900 }],
    });
    return invoices.finalizeInvoice(actor, draft.id, kleinunternehmerStand);
  }

  async function beleg(date: string, net: number, category: "edv" | "bewirtung", payment: "bank" | "privat") {
    docSeq++;
    const { id } = await documents.uploadDocument(actor, { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, docSeq % 256, 7]), filename: `s${docSeq}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Rechenzentrum Süd",
        supplierUstId: "",
        invoiceNumber: `S${docSeq}`,
        documentDate: date,
        dueDate: null,
        category,
        payment,
        note: "",
        amounts: [{ taxRate: 1900, net, tax: (net * 19) / 100 }],
        privateShare: 0,
        reverseCharge: null,
      }),
    );
    await documents.bookDocument(actor, id);
    return id;
  }

  for (const kontenrahmen of ["SKR03", "SKR04"] as const) {
    it(`EÜR mit und ohne Sammler gleich, je Buchung ihre ID und ihr Ausgleich (${kontenrahmen}, Ist)`, async () => {
      await reset(kontenrahmen);
      const bezahlt = await invoice("2026-03-02", 100_000);
      const ausgefallen = await invoice("2026-04-01", 20_000);
      const bar = await invoice("2026-05-04", 10_000);
      const edv = await beleg("2026-03-10", 40_000, "edv", "bank");
      await beleg("2026-06-03", 10_000, "bewirtung", "privat");
      const txs = await (async () => {
        await bank.importStatement(
          actor,
          {
            bytes: dkbCsv([
              umsatz("20.03.26", `RE ${bezahlt.number}`, "600,00"),
              umsatz("15.04.26", `RE ${bezahlt.number}`, "590,00"),
              umsatz("25.03.26", "RZ", "-476,00"),
            ]),
            filename: "s.csv",
          },
          null,
        );
        return sql<{ id: string; amount: number }[]>`select id, amount from bank_transactions order by booking_date`;
      })();
      await bank.allocate(actor, { kind: "invoice", transactionId: txs[0]!.id, invoiceId: bezahlt.id, amount: 60_000 });
      await bank.allocate(actor, { kind: "document", transactionId: txs[1]!.id, documentId: edv, amount: -47_600 });
      await bank.allocate(actor, { kind: "invoice", transactionId: txs[2]!.id, invoiceId: bezahlt.id, amount: 59_000 });
      await bank.writeOff(actor, { kind: "forderungsausfall", invoiceId: ausgefallen.id, date: "2026-09-30" });
      await cashInvoice.createCashInvoiceEntry(actor, { invoiceId: bar.id, date: "2026-05-10", amount: 11_900 }, "2026-05-10");

      const ohne = await euerJournal.euerAusJournal(2026);
      const gemeldet: Parameters<EuerBeitraege>[0][] = [];
      const mit = await euerJournal.euerAusJournal(2026, undefined, false, (b) => gemeldet.push(b));
      expect(mit).toEqual(ohne);
      expect(Object.keys(ohne.summe.zeilen).length).toBeGreaterThan(3);

      // Jede gemeldete Buchung trägt ihre eigene ID aus dem Journal, nicht die der Zahlung, Ausbuchung oder Kassenbuchung
      const journal = new Set((await sql<{ id: string }[]>`select id from journal_entries`).map((r) => r.id));
      for (const b of gemeldet) expect(journal.has(b.id), `${b.sourceType} ${b.id}`).toBe(true);
      const ausbuchung = gemeldet.find((b) => b.sourceType === "ausbuchung");
      expect(ausbuchung?.invoiceId).toBe(ausgefallen.id);
      expect(gemeldet.find((b) => b.sourceType === "kasse")?.invoiceId).toBe(bar.id);
    }, 60_000);
  }

  /** Gebuchter Beleg per Bank mit Teilabzug der Vorsteuer bzw. Privatanteil */
  async function belegMit(
    date: string,
    category: "edv" | "software" | "bewirtung",
    net: number,
    taxRate: 1900 | 700,
    mehr: { vorsteuerAnteil?: number; privateShare?: number } = {},
  ) {
    docSeq++;
    const { id } = await documents.uploadDocument(actor, { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, docSeq % 256, 6]), filename: `n${docSeq}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Rechenzentrum Süd",
        supplierUstId: "",
        invoiceNumber: `N${docSeq}`,
        documentDate: date,
        dueDate: null,
        category,
        payment: "bank",
        note: "",
        amounts: [{ taxRate, net, tax: Math.round((net * taxRate) / 10_000) }],
        ...(mehr.vorsteuerAnteil ? { vorsteuerAnteil: mehr.vorsteuerAnteil } : {}),
        privateShare: mehr.privateShare ?? 0,
        reverseCharge: null,
      }),
    );
    await documents.bookDocument(actor, id);
    return id;
  }

  // Die Konten je Betrag für die BWA (#1635) entstehen auch über das Nebenbuch (Teilabzug, Privatanteil, Verrechnung) und für
  // die nicht abziehbaren Teile (Bewirtung, Gewerbesteuer): Die EÜR rechnet dabei gleich, und je Buchung ergeben die Konten
  // genau ihre Beträge
  for (const [kontenrahmen, versteuerung] of [
    ["SKR03", "ist"],
    ["SKR04", "soll"],
  ] as const) {
    it(`EÜR mit und ohne Sammler gleich über das Nebenbuch und mit Gewerbesteuer, Konten je Buchung vollständig (${kontenrahmen}, ${versteuerung})`, async () => {
      await reset(kontenrahmen, versteuerung);
      // Teilabzug in drei Raten: kumuliert gerundet (euer-belegzahlungen.ts), nicht je Rate
      const teilabzug = await belegMit("2026-03-02", "edv", 10_001, 1900, { vorsteuerAnteil: 5_000 });
      const bewirtung = await belegMit("2026-03-03", "bewirtung", 10_001, 1900, { privateShare: 20 });
      const rechnung = await belegMit("2026-03-05", "edv", 10_000, 1900);
      const gutschrift = await belegMit("2026-03-06", "software", -3_000, 700);
      await bank.importStatement(
        actor,
        {
          bytes: dkbCsv([
            umsatz("10.03.26", "Rate 1", "-40,01"),
            umsatz("11.03.26", "Rate 2", "-40,01"),
            umsatz("12.03.26", "Rate 3", "-38,99"),
            umsatz("13.03.26", "Ratskeller 1", "-59,51"),
            umsatz("14.03.26", "Ratskeller 2", "-59,50"),
            umsatz("15.03.26", "Gewerbesteuer", "-300,00"),
            umsatz("16.03.26", "Säumniszuschlag", "-3,00"),
          ]),
          filename: "nebenbuch.csv",
        },
        null,
      );
      const txs = await sql<{ id: string; amount: number }[]>`select id, amount from bank_transactions order by booking_date`;
      for (const t of txs.slice(0, 3)) await bank.allocate(actor, { kind: "document", transactionId: t.id, documentId: teilabzug, amount: t.amount });
      for (const t of txs.slice(3, 5)) await bank.allocate(actor, { kind: "document", transactionId: t.id, documentId: bewirtung, amount: t.amount });
      await bank.allocate(actor, { kind: "steuer", transactionId: txs[5]!.id, amount: -30_000, steuer: { art: "gewst", jahr: 2025, posten: "steuer" } });
      await bank.allocate(actor, { kind: "steuer", transactionId: txs[6]!.id, amount: -300, steuer: { art: "gewst", jahr: 2025, posten: "saeumnis" } });
      const { settleDocuments } = await import("../bank/verrechnung.ts");
      await settleDocuments(actor, { documentId: rechnung, counterDocumentId: gutschrift, amount: 3_210, date: "2026-03-20", note: "verrechnet" });

      const ohne = await euerJournal.euerAusJournal(2026);
      const beitraege: EuerAusJournal[] = [];
      const mit = await euerJournal.euerAusJournal(2026, undefined, false, (_b, beitrag) => beitraege.push(beitrag));
      expect(mit).toEqual(ohne);
      expect(ohne.summe.gewerbesteuerNichtAbziehbar).toBe(30_300);
      expect(ohne.summe.bewirtungNichtAbziehbar).toBeGreaterThan(0);

      // Je Buchung: die Konten ergeben jede Zeile der EÜR und jeden nicht abziehbaren Teil
      for (const b of beitraege) {
        const soll: Record<string, number> = {
          ...b.zeilen,
          bewirtungNichtAbziehbar: b.bewirtungNichtAbziehbar,
          gewerbesteuerNichtAbziehbar: b.gewerbesteuerNichtAbziehbar,
        };
        const ist: Record<string, number> = {};
        for (const k of b.konten ?? []) ist[k.zeile] = (ist[k.zeile] ?? 0) + k.betrag;
        for (const [zeile, betrag] of Object.entries(soll)) expect(ist[zeile] ?? 0, zeile).toBe(betrag);
      }
    }, 60_000);
  }
});

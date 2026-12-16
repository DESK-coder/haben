import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/*
 * Mahngebühren und Verzugszinsen an Lieferanten (#610): „Direkt buchen“ mit eigener Art, auch als Teil einer Aufteilung.
 * Aufwand ohne Vorsteuer: Beleg 92,90 € plus Mahngebühr 3,00 € ergeben die Abbuchung von 95,90 €. Je Kontenrahmen und
 * Rechtsform ein Fall, die EÜR aus dem Journal, dazu die Gegenprobe der Art „vom Kunden“. Beträge und Namen sind erfunden.
 */

const COMPANY_IBAN = "DE89370400440532013000";
const LIEFERANT_IBAN = "DE02100100100006820101";

const VARIANTEN = [
  ["SKR03", "ist", "einzelunternehmen", { bank: "1200", mahngebuehr: "4900", verzugszins: "2110", vorsteuer: "1576" }],
  ["SKR04", "soll", "gmbh", { bank: "1800", mahngebuehr: "6300", verzugszins: "7310", vorsteuer: "1406" }],
] as const;

function dkbCsv(rows: [datum: string, zweck: string, betrag: string][]) {
  const header = `"Girokonto";"DE12 1203 0000 1234 5678 90"\n""\n`;
  const columns = `"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n`;
  const body = rows
    .map(([datum, zweck, betrag]) => {
      const ausgang = betrag.startsWith("-");
      return [
        datum,
        datum,
        "Gebucht",
        ausgang ? "Testfirma" : "Codewerk Lizenzen GmbH",
        ausgang ? "Codewerk Lizenzen GmbH" : "Testfirma",
        zweck,
        ausgang ? "Ausgang" : "Eingang",
        LIEFERANT_IBAN,
        betrag,
        "",
        "",
        "",
      ]
        .map((c) => `"${c}"`)
        .join(";");
    })
    .join("\n");
  return { bytes: new TextEncoder().encode(`﻿${header}${columns}${body}\n`), filename: "auszug.csv" };
}

describe.skipIf(!testDatabaseUrl)("Mahngebühren und Verzugszinsen an Lieferanten (Postgres)", () => {
  let bank: typeof import("./index.ts");
  let documents: typeof import("../belege/index.ts");
  let annual: typeof import("../jahreserklaerung/annual.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let folge = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("./index.ts");
    documents = await import("../belege/index.ts");
    annual = await import("../jahreserklaerung/annual.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function firma(kontenrahmen: string, versteuerung: string, rechtsform: string) {
    await leeren(sql)`truncate write_offs, allocations, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries,
      document_cancellations, document_settlements, document_amounts, document_splits, documents, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen,
                                   payment_term_days, rechtsform, kleinunternehmer)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', ${COMPANY_IBAN}, ${versteuerung}, ${kontenrahmen}, 14, ${rechtsform}, false)`;
  }

  const idVon = async (zweck: string) => (await sql<{ id: string }[]>`select id from bank_transactions where purpose = ${zweck}`)[0]!.id;

  /** Beleg 92,90 € brutto (78,07 netto + 14,83 Umsatzsteuer), gebucht */
  async function beleg(nummer: string) {
    folge++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, folge % 256, 37]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `beleg-${folge}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Codewerk Lizenzen GmbH",
        supplierUstId: "",
        invoiceNumber: nummer,
        documentDate: "2026-09-15",
        dueDate: null,
        category: "software",
        payment: "bank",
        note: "",
        amounts: [{ taxRate: 1900, net: 78_07, tax: 14_83 }],
      }),
    );
    await documents.bookDocument(actor, id);
    return id;
  }

  /** Zeilen der Zuordnungen eines Umsatzes je Art, aufsteigend nach Konto */
  async function zeilen(transactionId: string, kind: string) {
    const rows = await sql<{ account: string; debit: number; credit: number; description: string }[]>`
      select l.account, l.debit, l.credit, e.description from journal_lines l
      join journal_entries e on e.id = l.entry_id
      join allocations a on a.id = e.source_id
      where e.source_type = 'allocation' and a.transaction_id = ${transactionId} and a.kind = ${kind} order by l.account`;
    return rows.map((r) => ({ account: r.account, debit: r.debit, credit: r.credit, description: r.description }));
  }

  it.each(VARIANTEN)(
    "%s, %s-Versteuerung, %s: einfacher Umsatz bucht Aufwand ohne Vorsteuer",
    async (kontenrahmen, versteuerung, rechtsform, k) => {
      await firma(kontenrahmen, versteuerung, rechtsform);
      await bank.importStatement(
        actor,
        dkbCsv([
          ["10.09.26", "Mahnung 1", "-3,00"],
          ["11.09.26", "Zinsen 1", "-1,25"],
          ["12.09.26", "Erstattung 1", "3,00"],
        ]),
        null,
      );
      const mahnung = await idVon("Mahnung 1");
      const zins = await idVon("Zinsen 1");
      const erstattung = await idVon("Erstattung 1");
      await bank.allocate(actor, { kind: "mahngebuehrGezahlt", transactionId: mahnung, amount: -3_00 });
      await bank.allocate(actor, { kind: "verzugszinsGezahlt", transactionId: zins, amount: -1_25 });
      await bank.allocate(actor, { kind: "mahngebuehrGezahlt", transactionId: erstattung, amount: 3_00 });

      expect(await zeilen(mahnung, "mahngebuehrGezahlt")).toEqual([
        { account: k.bank, debit: 0, credit: 3_00, description: "Codewerk Lizenzen GmbH · Mahngebühren (gezahlt)" },
        { account: k.mahngebuehr, debit: 3_00, credit: 0, description: "Codewerk Lizenzen GmbH · Mahngebühren (gezahlt)" },
      ]);
      expect((await zeilen(zins, "verzugszinsGezahlt")).map(({ account, debit, credit }) => ({ account, debit, credit }))).toEqual(
        [
          { account: k.verzugszins, debit: 1_25, credit: 0 },
          { account: k.bank, debit: 0, credit: 1_25 },
        ].sort((a, b) => a.account.localeCompare(b.account)),
      );
      // Die Erstattung mindert den Aufwand: Bank im Soll, Aufwandskonto im Haben
      expect((await zeilen(erstattung, "mahngebuehrGezahlt")).map(({ account, debit, credit }) => ({ account, debit, credit }))).toEqual(
        [
          { account: k.bank, debit: 3_00, credit: 0 },
          { account: k.mahngebuehr, debit: 0, credit: 3_00 },
        ].sort((a, b) => a.account.localeCompare(b.account)),
      );
      // Nie eine Vorsteuerzeile
      const vorsteuer = await sql`select 1 from journal_lines where account = ${k.vorsteuer}`;
      expect(vorsteuer).toHaveLength(0);
    },
    30_000,
  );

  it.each(VARIANTEN)(
    "%s, %s, %s: Beleg 92,90 € und Mahngebühr 3,00 € teilen die Abbuchung 95,90 €; Vorsteuer nur aus dem Beleg",
    async (kontenrahmen, versteuerung, rechtsform, k) => {
      await firma(kontenrahmen, versteuerung, rechtsform);
      await bank.importStatement(actor, dkbCsv([["20.09.26", "Rechnung L-1001 mit Mahngebühr", "-95,90"]]), null);
      const transactionId = await idVon("Rechnung L-1001 mit Mahngebühr");
      const documentId = await beleg("L-1001");

      await bank.allocateSplit(actor, {
        transactionId,
        parts: [
          { kind: "document", documentId, amount: -92_90 },
          { kind: "mahngebuehrGezahlt", amount: -3_00 },
        ],
      });

      expect((await zeilen(transactionId, "mahngebuehrGezahlt")).map(({ account, debit, credit }) => ({ account, debit, credit }))).toEqual(
        [
          { account: k.bank, debit: 0, credit: 3_00 },
          { account: k.mahngebuehr, debit: 3_00, credit: 0 },
        ].sort((a, b) => a.account.localeCompare(b.account)),
      );
      const [offen] = await sql<{ open: string }[]>`select coalesce(sum(amount), 0)::text as open from allocations where transaction_id = ${transactionId}`;
      expect(Number(offen!.open)).toBe(-95_90);
      // Die Vorsteuer steht genau einmal da und stammt aus dem Beleg: 14,83 €
      const vorsteuer = await sql<{ debit: number; credit: number; kind: string }[]>`
      select l.debit, l.credit, a.kind from journal_lines l join journal_entries e on e.id = l.entry_id
      left join allocations a on a.id = e.source_id and e.source_type = 'allocation'
      where l.account = ${k.vorsteuer}`;
      expect(vorsteuer.map((r) => r.debit + r.credit)).toEqual([14_83]);
      expect(vorsteuer.some((r) => r.kind === "mahngebuehrGezahlt")).toBe(false);
    },
    30_000,
  );

  it("Aufteilung: Verzugszinsen und Mahngebühr in einem Umsatz neben dem Beleg", async () => {
    await firma("SKR03", "ist", "einzelunternehmen");
    await bank.importStatement(actor, dkbCsv([["21.09.26", "Rechnung L-1002 mit Mahnung und Zinsen", "-97,15"]]), null);
    const transactionId = await idVon("Rechnung L-1002 mit Mahnung und Zinsen");
    const documentId = await beleg("L-1002");
    await bank.allocateSplit(actor, {
      transactionId,
      parts: [
        { kind: "document", documentId, amount: -92_90 },
        { kind: "mahngebuehrGezahlt", amount: -3_00 },
        { kind: "verzugszinsGezahlt", amount: -1_25 },
      ],
    });
    expect((await zeilen(transactionId, "mahngebuehrGezahlt")).map((r) => r.account)).toEqual(["1200", "4900"]);
    expect((await zeilen(transactionId, "verzugszinsGezahlt")).map((r) => r.account)).toEqual(["1200", "2110"]);
  }, 30_000);

  it.each([
    ["SKR03", "ist"],
    ["SKR04", "soll"],
  ] as const)(
    "%s, %s-Versteuerung: die EÜR aus dem Journal zählt Verzugszinsen als übrige Schuldzinsen, Mahngebühren als Sonstigen Aufwand",
    async (kontenrahmen, versteuerung) => {
      await firma(kontenrahmen, versteuerung, "einzelunternehmen");
      await bank.importStatement(
        actor,
        dkbCsv([
          ["10.09.26", "Mahnung 1", "-3,00"],
          ["11.09.26", "Zinsen 1", "-1,25"],
          ["12.09.26", "Erstattung 1", "1,00"],
        ]),
        null,
      );
      await bank.allocate(actor, { kind: "mahngebuehrGezahlt", transactionId: await idVon("Mahnung 1"), amount: -3_00 });
      await bank.allocate(actor, { kind: "verzugszinsGezahlt", transactionId: await idVon("Zinsen 1"), amount: -1_25 });
      await bank.allocate(actor, { kind: "mahngebuehrGezahlt", transactionId: await idVon("Erstattung 1"), amount: 1_00 });
      const euer = await annual.euerYear(2026);
      expect({ schuldzinsen: euer.figures["schuldzinsen"], sonstiges: euer.figures["uebrige"], gewinn: euer.gewinn }).toEqual({
        schuldzinsen: 1_25,
        sonstiges: 2_00,
        gewinn: -3_25,
      });
    },
    30_000,
  );

  it("Gegenprobe: Mahngebühren und Verzugszinsen vom Kunden bleiben ein Ertrag auf 2650", async () => {
    await firma("SKR03", "ist", "einzelunternehmen");
    await bank.importStatement(actor, dkbCsv([["10.09.26", "Mahngebühr Kunde", "15,00"]]), null);
    const transactionId = await idVon("Mahngebühr Kunde");
    await bank.allocate(actor, { kind: "mahnerloes", transactionId, amount: 15_00 });
    expect((await zeilen(transactionId, "mahnerloes")).map(({ account, debit, credit }) => ({ account, debit, credit }))).toEqual([
      { account: "1200", debit: 15_00, credit: 0 },
      { account: "2650", debit: 0, credit: 15_00 },
    ]);
  }, 30_000);
});

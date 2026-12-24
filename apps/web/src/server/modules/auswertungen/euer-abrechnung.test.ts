import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

function dkbCsv(date: string, amount: string) {
  const columns = [
    "Buchungsdatum",
    "Wertstellung",
    "Status",
    "Zahlungspflichtige*r",
    "Zahlungsempfänger*in",
    "Verwendungszweck",
    "Umsatztyp",
    "IBAN",
    "Betrag (€)",
    "Gläubiger-ID",
    "Mandatsreferenz",
    "Kundenreferenz",
  ];
  const row = [date, date, "Gebucht", "Testfirma", "Lieferant", "Testzahlung", "Ausgang", "DE02100100100006820101", amount, "", "", ""];
  const csvRow = (cells: string[]) => cells.map((c) => `"${c}"`).join(";");
  return new TextEncoder().encode(`"Girokonto";"DE12 1203 0000 1234 5678 90"\n""\n${csvRow(columns)}\n${csvRow(row)}\n`);
}

/*
 * Die EÜR einer Abrechnung über einen Zeitraum (#3005): Die Kostenpositionen sind die Aufstellung, gebucht und
 * versteuert wird die Differenz. Bei mehreren Kostenpositionen im selben Steuersatz trägt `auswertungsKontierung`
 * eine Aufteilung der Kosten; die darf nicht an die Zahlungsanteile gelangen, sonst verteilt `paidTaxShares` die
 * Kosten gegen die Differenz und schlägt die Abweichung auf die erste Zeile. Alle Beträge sind erfunden.
 */
describe.skipIf(!testDatabaseUrl)("EÜR einer Abrechnung: die Differenz, nicht die Kostenpositionen (Postgres, #3212)", () => {
  let sql: postgres.Sql;
  let documents: typeof import("../belege/documents.ts");
  let bank: typeof import("../bank/index.ts");
  let quelle: typeof import("./euer-quelle.ts");
  let abgleich: typeof import("./abgleich.ts");
  let nebenbuch: typeof import("./euer-journal-nebenbuch.ts");
  let db: typeof import("../../db/index.ts").db;
  const actor = "euer-abrechnung-test";
  let seq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    db = (await import("../../db/index.ts")).db;
    documents = await import("../belege/documents.ts");
    bank = await import("../bank/index.ts");
    quelle = await import("./euer-quelle.ts");
    abgleich = await import("./abgleich.ts");
    nebenbuch = await import("./euer-journal-nebenbuch.ts");
  }, 30_000);
  afterAll(async () => {
    await sql?.end();
  });

  async function reset() {
    await leeren(sql)`truncate document_cancellations, document_settlements, vat_returns, write_offs, allocations,
      bank_transactions, bank_imports, bank_accounts, cash_entries, asset_depreciations, assets, journal_lines,
      journal_entries, document_splits, document_amounts, documents, year_closings, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Testweg 1', '93047', 'Regensburg', 'test@example.com', '198/113/10010', 'BY', 'ist', 'SKR03')`;
  }

  /**
   * Aufwand 345,00 € aus zwei Positionen zu 100,00 € netto mit 19 % und einer zu 100,00 € netto mit 7 %; Vorauszahlung
   * 300,00 €, Nachzahlung 45,00 €. `anteil19` ist der Vorsteueranteil des 19-%-Satzes, der 7-%-Satz ist nicht abziehbar.
   */
  async function abrechnung(anteil19: number): Promise<string> {
    seq++;
    const { id } = await documents.uploadDocument(actor, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seq % 256, Math.floor(seq / 256), 31]),
      filename: `euer-abrechnung-${seq}.jpg`,
    });
    await documents.updateDocument(actor, id, {
      supplierName: "Beispiel Softwareabrechnung",
      supplierUstId: "",
      invoiceNumber: `SA-2026-${seq}`,
      documentDate: "2026-09-15",
      dueDate: null,
      category: null,
      ownAccountId: null,
      payment: "bank",
      note: "",
      privateShare: 0,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      positions: [
        { category: "software", ownAccountId: null, taxRate: 1900, net: 10_000, tax: null, description: "", parentId: null },
        { category: "software", ownAccountId: null, taxRate: 1900, net: 10_000, tax: null, description: "", parentId: null },
        { category: "software", ownAccountId: null, taxRate: 700, net: 10_000, tax: null, description: "", parentId: null },
      ],
      amounts: [
        { taxRate: 1900, net: 0, tax: 0, vorsteuerAnteil: anteil19 },
        { taxRate: 700, net: 0, tax: 0, vorsteuerAnteil: 0 },
      ],
      statedGross: null,
      abrechnung: { aufwand: 34_500, zahlungen: [30_000], saldo: 4_500, kostensumme: 34_500, betrag: 4_500 },
    });
    return id;
  }

  /**
   * Abrechnung mit Privatanteil (#3005): Kostensumme 1.190,00 € (1.000,00 € zu 19 %), davon 20 % privat; Vorauszahlung
   * 833,00 €, Nachzahlung 357,00 €. Die Entnahme ist 20 % der Differenz von 357,00 €: 60,00 € netto und 11,40 € Steuer.
   */
  async function abrechnungMitPrivat(): Promise<string> {
    seq++;
    const { id } = await documents.uploadDocument(actor, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seq % 256, Math.floor(seq / 256), 41]),
      filename: `euer-abrechnung-privat-${seq}.jpg`,
    });
    type Eingabe = Parameters<typeof documents.updateDocument>[2];
    await documents.updateDocument(actor, id, {
      supplierName: "Beispiel Hausverwaltung",
      supplierUstId: "",
      invoiceNumber: `AW-2026-${seq}`,
      documentDate: "2026-09-15",
      dueDate: null,
      category: null,
      ownAccountId: null,
      payment: "bank",
      note: "",
      privateShare: 0,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      positions: [
        { category: "miete", ownAccountId: null, taxRate: 1900, net: 80_000, tax: null, description: "", parentId: null },
        {
          category: "privatentnahme",
          ownAccountId: null,
          taxRate: 1900,
          net: 20_000,
          tax: null,
          description: "",
          parentId: 1,
          allocation: { kind: "area", business: 4, total: 5 },
        },
      ],
      amounts: [{ taxRate: 1900, net: 0, tax: 0, vorsteuerAnteil: 10_000 }],
      statedGross: null,
      abrechnung: { aufwand: 119_000, zahlungen: [83_300], saldo: 35_700, kostensumme: 119_000, betrag: 35_700 },
    } as Eingabe);
    return id;
  }

  /**
   * Guthaben aus einer Abrechnung mit Privatanteil (#3005): dieselbe Aufstellung wie oben, aber die Vorauszahlungen
   * übersteigen den Aufwand um 110,00 €; die Erstattung wird nach § 17 Abs. 1 Satz 2 UStG erst mit dem Rückfluss
   * gezogen (`erstattetBezahltes`), die Vorsteuer steht bis dahin auf dem Zwischenkonto. Differenz 19 %: −92,44 € netto
   * und −17,56 € Steuer, 20 % privat sind −18,49 € netto und −3,51 € Steuer; betrieblich bleiben −73,95 € und −14,05 €.
   */
  async function abrechnungGuthabenMitPrivat(): Promise<string> {
    seq++;
    const { id } = await documents.uploadDocument(actor, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seq % 256, Math.floor(seq / 256), 51]),
      filename: `euer-abrechnung-guthaben-${seq}.jpg`,
    });
    type Eingabe = Parameters<typeof documents.updateDocument>[2];
    await documents.updateDocument(actor, id, {
      supplierName: "Beispiel Hausverwaltung",
      supplierUstId: "",
      invoiceNumber: `AG-2026-${seq}`,
      documentDate: "2026-09-15",
      dueDate: null,
      category: null,
      ownAccountId: null,
      payment: "bank",
      note: "",
      privateShare: 0,
      erstattetBezahltes: true,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      positions: [
        { category: "miete", ownAccountId: null, taxRate: 1900, net: 80_000, tax: null, description: "", parentId: null },
        {
          category: "privatentnahme",
          ownAccountId: null,
          taxRate: 1900,
          net: 20_000,
          tax: null,
          description: "",
          parentId: 1,
          allocation: { kind: "area", business: 4, total: 5 },
        },
      ],
      amounts: [{ taxRate: 1900, net: 0, tax: 0, vorsteuerAnteil: 10_000 }],
      statedGross: null,
      abrechnung: { aufwand: 119_000, zahlungen: [130_000], saldo: -11_000, kostensumme: 119_000, betrag: -11_000 },
    } as Eingabe);
    return id;
  }

  async function transaction(date: string, amount: string) {
    await bank.importStatement(actor, { bytes: dkbCsv(date, amount), filename: `zahlung-${seq}-${date}-${amount}.csv` }, null);
    const [row] = await sql<{ id: string; amount: number }[]>`select id, amount from bank_transactions order by created_at desc limit 1`;
    return row!;
  }

  const betrag = (euer: Awaited<ReturnType<typeof quelle.euerAusDemJournal>>, key: string) =>
    [...euer.einnahmen, ...euer.ausgaben].find((l) => l.key === key)?.amount ?? 0;

  async function erwartet(ausgabe: number, vorsteuer: number, key = "ausgabe:software") {
    const journal = await quelle.euerAusDemJournal(2026, db);
    expect(betrag(journal, key)).toBe(ausgabe);
    expect(betrag(journal, "vorsteuer")).toBe(vorsteuer);
    expect(abgleich.abweichungen((await abgleich.euerAbgleich(2026)).zeilen)).toEqual([]);
  }

  it("Teilabzug 50 %: die Wirkung der Zahlung rechnet die Differenz, nicht die Kostenpositionen", async () => {
    await reset();
    // 19 %: 25,21 € netto und 4,79 € Steuer → 2,40 € Vorsteuer; 7 %: 15,00 € brutto ohne Abzug
    const id = await abrechnung(5_000);
    await documents.bookDocument(actor, id);
    const zahlung = await transaction("20.10.26", "-45,00");
    await bank.allocate(actor, { kind: "document", documentId: id, transactionId: zahlung.id, amount: zahlung.amount });
    await erwartet(4_260, 240);
  });

  it("Teilzahlung ohne Teilabzug: der Nebenbuchpfad rechnet die Differenz, nicht die Kostenpositionen", async () => {
    await reset();
    const id = await abrechnung(10_000);
    await documents.bookDocument(actor, id);
    // Erste Rate 30,00 € von 45,00 € (zwei Drittel): 19 % 16,80 € netto/3,20 € Steuer, 7 % 10,00 € brutto
    const erste = await transaction("20.10.26", "-30,00");
    await bank.allocate(actor, { kind: "document", documentId: id, transactionId: erste.id, amount: erste.amount });
    await erwartet(2_680, 320);
    // Rest 15,00 €: zusammen 40,21 € Aufwand und 4,79 € Vorsteuer
    const zweite = await transaction("20.11.26", "-15,00");
    await bank.allocate(actor, { kind: "document", documentId: id, transactionId: zweite.id, amount: zweite.amount });
    await erwartet(4_021, 479);
  });

  it("übergibt dem Nebenbuch für eine Abrechnung keine Aufteilung der Kostenpositionen", async () => {
    await reset();
    const id = await abrechnung(10_000);
    const neben = (await nebenbuch.belegNebenbuecher(db, [id], new Map())).get(id)!;
    expect(neben.splits).toBeUndefined();
    // Der volle Differenzbetrag gezahlt: dieselbe Wirkung, auch ohne Ereigniskennung (direkt aus dem Nebenbuch)
    const wirkung = nebenbuch.belegTeilzahlung(2026, neben, 4_500);
    expect(wirkung.zeilen["ausgabe:software"]).toBe(4_021);
    expect(wirkung.zeilen.vorsteuer).toBe(479);
  });

  it("Privatanteil einer Abrechnung: die Wirkung der Zahlung zieht die Entnahme von der Differenz ab", async () => {
    await reset();
    const id = await abrechnungMitPrivat();
    await documents.bookDocument(actor, id);
    const neben = (await nebenbuch.belegNebenbuecher(db, [id], new Map())).get(id)!;
    // Volle Differenz 357,00 €: 20 % privat sind 60,00 € netto und 11,40 € Steuer; betrieblich 240,00 € und 45,60 €
    const wirkung = nebenbuch.belegTeilzahlung(2026, neben, 35_700);
    expect(wirkung.zeilen["ausgabe:miete"]).toBe(24_000);
    expect(wirkung.zeilen.vorsteuer).toBe(4_560);
    // Dieselbe Wirkung nach dem Buchen: volle Differenz 357,00 € über die Bank gezahlt
    const zahlung = await transaction("20.10.26", "-357,00");
    await bank.allocate(actor, { kind: "document", documentId: id, transactionId: zahlung.id, amount: zahlung.amount });
    await erwartet(24_000, 4_560, "ausgabe:miete");
  });

  it("Guthaben mit Privatanteil und geparkter Vorsteuer: die Erstattung kürzt die Vorsteuer um den privaten Anteil", async () => {
    await reset();
    const id = await abrechnungGuthabenMitPrivat();
    await documents.bookDocument(actor, id);
    // Vor dem Rückfluss steht die Vorsteuer auf dem Zwischenkonto und wirkt nicht in der EÜR
    await erwartet(0, 0, "ausgabe:miete");
    const erstattung = await transaction("20.10.26", "110,00");
    await bank.allocate(actor, { kind: "document", documentId: id, transactionId: erstattung.id, amount: erstattung.amount });
    // Betrieblich bleiben 80 % der Differenz: 73,95 € Aufwand und 14,05 € Vorsteuer
    await erwartet(-7_395, -1_405, "ausgabe:miete");
  });
});

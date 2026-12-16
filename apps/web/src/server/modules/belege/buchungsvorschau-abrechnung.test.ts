import type { ExpenseCategory } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * „So wird gebucht“ bei einer Abrechnung über einen Zeitraum (#3005): Gebucht wird die Differenz aus Aufwand und
 * Zahlungen, nicht die Aufstellung der Kosten. Die Vorschau rechnet aus dem Stand des Formulars die Zeilen, die das
 * Buchen schreibt — mit den Positionen als Beträgen zeigt sie die Kostensumme, und mit dem schon gebuchten Abschlag
 * stünde der Aufwand doppelt in den Büchern. Geprüft wird gegen die Gegenrechnung: dieselben Zeilen wie das Journal
 * nach `bookDocument`. Alle Beträge sind erfunden.
 */

const KONTEN = {
  SKR03: { aufwand: "4900", vorsteuer: "1576", verbindlichkeiten: "1600" },
  // SKR04 führt die Vorsteuer je Satz getrennt: 1401 zu 7 %, 1406 zu 19 %
  SKR04: { aufwand: "6300", vorsteuer: "1401", verbindlichkeiten: "3300" },
} as const;

describe.skipIf(!testDatabaseUrl)("Buchungsvorschau einer Abrechnung (Postgres, #3005)", () => {
  let documents: typeof import("./documents.ts");
  let vorschau: typeof import("./buchungsvorschau.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let seq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("./documents.ts");
    vorschau = await import("./buchungsvorschau.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function reset(kontenrahmen: "SKR03" | "SKR04") {
    await leeren(sql)`truncate document_cancellations, write_offs, allocations, cash_entries, journal_lines, journal_entries,
      document_splits, document_amounts, documents, exchange_rates, year_closings, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen, kleinunternehmer)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY', 'soll', ${kontenrahmen}, false)`;
  }

  type Eingabe = Parameters<typeof documents.updateDocument>[2];
  type Merker = NonNullable<Eingabe["abrechnung"]>;

  /** Kostenposition der Aufstellung: Netto je Steuersatz, die Steuer verteilt Haben aus dem Satz */
  const position = (net: number, taxRate: number) => ({
    category: "sonstiges" as ExpenseCategory,
    taxRate,
    net,
    tax: null,
    description: "",
    parentId: null,
  });

  /** Privatanteil nach Fläche unter einer Kostenposition: `business` von `total` Teilen betrieblich, der Rest privat */
  const entnahme = (net: number, taxRate: number, parentId: number, business: number, total: number) => ({
    category: "privatentnahme" as ExpenseCategory,
    taxRate,
    net,
    tax: null,
    description: "",
    parentId,
    allocation: { kind: "area" as const, business, total },
  });

  const eingabe = (abrechnung: Merker, positions: Eingabe["positions"], fall: Partial<Eingabe> = {}) =>
    ({
      supplierName: "Beispiel Stadtwerke",
      supplierUstId: "",
      invoiceNumber: `AW-${seq}`,
      documentDate: "2026-11-04",
      dueDate: null,
      category: null,
      ownAccountId: null,
      payment: "bank",
      note: "",
      privateShare: 0,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      positions,
      // Die Maske schickt bei einer Abrechnung keine Beträge: Der Server rechnet sie aus dem Merker
      amounts: [],
      statedGross: null,
      abrechnung,
      ...fall,
    }) as Eingabe;

  const ohneMerker = (fall: Eingabe) => {
    const ohne = { ...fall } as Record<string, unknown>;
    delete ohne.abrechnung;
    return ohne as unknown as Eingabe;
  };

  async function beleg(fall: Eingabe) {
    seq++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, seq % 256, Math.floor(seq / 256), 74]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `abrechnung-${seq}.jpg` });
    await documents.updateDocument(actor, id, fall);
    return id;
  }

  /** Die Zeilen im Journal, wie gebucht() sie liefert: Beleg und getrennte Zahlung, ohne Nullzeilen */
  const gebucht = async (id: string) => {
    const zeilen = await sql<{ art: string; date: string; account: string; debit: string; credit: string }[]>`
      select e.source_type as art, e.date::text as date, l.account, l.debit, l.credit
      from journal_lines l join journal_entries e on e.id = l.entry_id
      where e.source_type in ('document', 'belegzahlung') and e.source_id = ${id}`;
    return zeilen
      .map((l) => ({ art: l.art === "document" ? "beleg" : "zahlung", datum: l.date, account: l.account, debit: Number(l.debit), credit: Number(l.credit) }))
      .filter((l) => l.debit !== 0 || l.credit !== 0);
  };

  /** Das Journal hält keine Reihenfolge der Zeilen fest */
  const sortiert = <Z extends { account: string; debit: number; datum?: string }>(zeilen: Z[]) =>
    [...zeilen].sort((a, b) => (a.datum ?? "").localeCompare(b.datum ?? "") || a.account.localeCompare(b.account) || a.debit - b.debit);

  /** Alle Zeilen der Vorschau flach, wie gebucht() sie liefert; ein Grund statt Zeilen ist hier ein Fehlschlag */
  const flach = (ergebnis: Awaited<ReturnType<typeof vorschau.buchungsvorschau>>) => {
    if (!("buchungen" in ergebnis)) throw new Error(ergebnis.problem);
    return ergebnis.buchungen.flatMap((b) => b.zeilen.map(({ account, debit, credit }) => ({ art: b.art, datum: b.datum, account, debit, credit })));
  };

  it("bucht die Nachzahlung, nicht die Aufstellung der Kosten", async () => {
    await reset("SKR03");
    const k = KONTEN.SKR03;
    // Aufwand des Zeitraums 119,00 € brutto (100,00 € netto zu 19 %), Abschlag 100,00 €, Nachzahlung 19,00 €
    const fall = eingabe({ aufwand: 11_900, zahlungen: [10_000], saldo: 1_900, kostensumme: 11_900, betrag: 1_900 }, [position(10_000, 1900)]);
    const id = await beleg(fall);
    const zeilen = flach(await vorschau.buchungsvorschau(id, fall));
    expect(zeilen).toEqual([
      { art: "beleg", datum: "2026-11-04", account: k.aufwand, debit: 1_597, credit: 0 },
      { art: "beleg", datum: "2026-11-04", account: k.vorsteuer, debit: 303, credit: 0 },
      { art: "beleg", datum: "2026-11-04", account: k.verbindlichkeiten, debit: 0, credit: 1_900 },
    ]);
    // Gegenrechnung: genau diese Zeilen schreibt auch das Buchen
    await documents.bookDocument(actor, id);
    expect(sortiert(zeilen)).toEqual(sortiert(await gebucht(id)));
  }, 30_000);

  it("zeigt die Entnahme einer Abrechnung und bucht sie dann so wie das Journal", async () => {
    await reset("SKR03");
    const k = KONTEN.SKR03;
    // Kosten 119,00 € brutto zu 19 % (100,00 € netto), davon 40 % privat; Vorauszahlungen 100,00 €, Nachzahlung 19,00 €
    const fall = eingabe({ aufwand: 11_900, zahlungen: [10_000], saldo: 1_900, kostensumme: 11_900, betrag: 1_900 }, [
      { ...position(6_000, 1900), category: "miete" as const },
      entnahme(4_000, 1900, 1, 6, 10),
    ]);
    const id = await beleg(fall);
    const zeilen = flach(await vorschau.buchungsvorschau(id, fall));
    // Die Entnahme ist 40 % der Differenz von 19,00 €: 7,60 € (6,39 € und 1,21 €). Aufwand 15,97 € minus 6,39 €, Vorsteuer
    // 3,03 € minus 1,21 €; die Entnahme steht als eigene Zeile mit 7,60 € im Soll, die Verbindlichkeit mit dem Saldo von
    // 19,00 € im Haben
    expect(sortiert(zeilen)).toEqual(
      sortiert([
        { art: "beleg", datum: "2026-11-04", account: "4210", debit: 958, credit: 0 },
        { art: "beleg", datum: "2026-11-04", account: k.vorsteuer, debit: 182, credit: 0 },
        { art: "beleg", datum: "2026-11-04", account: "1800", debit: 760, credit: 0 },
        { art: "beleg", datum: "2026-11-04", account: k.verbindlichkeiten, debit: 0, credit: 1_900 },
      ]),
    );
    await documents.bookDocument(actor, id);
    expect(sortiert(zeilen)).toEqual(sortiert(await gebucht(id)));
  }, 30_000);

  it("bucht ein Guthaben negativ und teilt es im Verhältnis der Nettokosten über deren Steuersätze", async () => {
    await reset("SKR04");
    const k = KONTEN.SKR04;
    // Kosten 104,90 € brutto (70,00 € zu 7 %, 30,00 € zu 0 %), Vorauszahlungen 120,00 €, Guthaben 15,10 €
    const fall = eingabe({ aufwand: 10_490, zahlungen: [12_000], saldo: -1_510, kostensumme: 10_490, betrag: -1_510 }, [
      position(7_000, 700),
      position(3_000, 0),
    ]);
    const id = await beleg(fall);
    const zeilen = flach(await vorschau.buchungsvorschau(id, fall));
    // Die Differenz fällt im Verhältnis der Nettokosten: 70,00 € zu 7 % und 30,00 € zu 0 %, also 70 % und 30 %; die Steuer
    // der 7-%-Zeile rechnet Haben aus dem Brutto (10,57 € -> 9,88 € netto, 0,69 € Steuer). Zwei Zeilen auf 6300, weil jeder
    // Satz seinen eigenen Steuerschlüssel trägt.
    expect(sortiert(zeilen)).toEqual(
      sortiert([
        { art: "beleg", datum: "2026-11-04", account: k.aufwand, debit: 0, credit: 988 },
        { art: "beleg", datum: "2026-11-04", account: k.vorsteuer, debit: 0, credit: 69 },
        { art: "beleg", datum: "2026-11-04", account: k.aufwand, debit: 0, credit: 453 },
        { art: "beleg", datum: "2026-11-04", account: k.verbindlichkeiten, debit: 1_510, credit: 0 },
      ]),
    );
    await documents.bookDocument(actor, id);
    expect(sortiert(zeilen)).toEqual(sortiert(await gebucht(id)));
  }, 30_000);

  it("Abrechnung ohne Kostenpositionen: die Vorschau rechnet aus den gespeicherten Beträgen und nennt nur die fehlende Kontierung", async () => {
    await reset("SKR03");
    const marker = { aufwand: 10_490, zahlungen: [12_000], saldo: -1_510, kostensumme: 10_490, betrag: -1_510 };
    const id = await beleg(eingabe(marker, [position(7_000, 700), position(3_000, 0)]));
    const ohnePositionen = eingabe(marker, []);
    const ergebnis = await vorschau.buchungsvorschau(id, ohnePositionen);
    // Die Aufteilung kommt aus den gespeicherten Beträgen; erst die fehlende Kategorie hält das Buchen an. Ohne den
    // Rückgriff auf document_amounts stünden hier auch „Beträge fehlen“ im Grund.
    expect(ergebnis).toEqual({ problem: "Noch nicht bereit: Kategorie fehlt." });
  }, 30_000);

  it("Abrechnung ohne Kostenpositionen und mit wirkungslosen Betragszeilen nennt den Randfall ohne Kostenpositionen", async () => {
    await reset("SKR03");
    const marker = { aufwand: 10_490, zahlungen: [12_000], saldo: -1_510, kostensumme: 10_490, betrag: -1_510 };
    const id = await beleg(eingabe(marker, [position(7_000, 700), position(3_000, 0)]));
    const ohnePositionen = eingabe(marker, [], { amounts: [{ taxRate: 1900, net: 0, tax: 0 }] });
    const ergebnis = await vorschau.buchungsvorschau(id, ohnePositionen);
    expect(ergebnis).toEqual({
      problem:
        "Die Differenz der Abrechnung lässt sich nicht aufteilen: Es gibt weder Kostenpositionen noch Beträge, aus denen sie sich auf die Steuersätze verteilen lässt; bitte Netto und Steuersatz der Beträge prüfen.",
    });
  }, 30_000);

  it("Vorschau ohne abrechnung (ältere Maske) hält den gespeicherten Merker und zeigt die Differenz", async () => {
    await reset("SKR03");
    const k = KONTEN.SKR03;
    const marker = { aufwand: 11_900, zahlungen: [10_000], saldo: 1_900, kostensumme: 11_900, betrag: 1_900 };
    const fall = eingabe(marker, [position(10_000, 1900)]);
    const id = await beleg(fall);
    const zeilen = flach(await vorschau.buchungsvorschau(id, ohneMerker(fall)));
    expect(zeilen).toEqual([
      { art: "beleg", datum: "2026-11-04", account: k.aufwand, debit: 1_597, credit: 0 },
      { art: "beleg", datum: "2026-11-04", account: k.vorsteuer, debit: 303, credit: 0 },
      { art: "beleg", datum: "2026-11-04", account: k.verbindlichkeiten, debit: 0, credit: 1_900 },
    ]);
    // Gegenrechnung: dieselben Zeilen schreibt das Buchen mit dem gespeicherten Merker
    await documents.bookDocument(actor, id);
    expect(sortiert(zeilen)).toEqual(sortiert(await gebucht(id)));
  }, 30_000);

  it("Vorschau mit neuem abrechnung: der gebaute Beleg übernimmt den Merker und bucht die Differenz", async () => {
    await reset("SKR03");
    const k = KONTEN.SKR03;
    const marker = { aufwand: 11_900, zahlungen: [10_000], saldo: 1_900, kostensumme: 11_900, betrag: 1_900 };
    const positions = [position(10_000, 1900)];
    const id = await beleg(ohneMerker(eingabe(marker, positions)));
    // Der gespeicherte Beleg trägt noch keinen Merker; die Maske setzt ihn erst für die Vorschau
    const zeilen = flach(await vorschau.buchungsvorschau(id, eingabe(marker, positions)));
    expect(zeilen).toEqual([
      { art: "beleg", datum: "2026-11-04", account: k.aufwand, debit: 1_597, credit: 0 },
      { art: "beleg", datum: "2026-11-04", account: k.vorsteuer, debit: 303, credit: 0 },
      { art: "beleg", datum: "2026-11-04", account: k.verbindlichkeiten, debit: 0, credit: 1_900 },
    ]);
  }, 30_000);
});

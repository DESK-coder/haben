import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { toFields, type Extraction } from "./extraction-schema.ts";
import { mitKontierung } from "./test-kontierung.ts";

/*
 * #2485 über die ganze Kette: Auslesung mit Vorzeichen je Betragszeile, Speichern, Buchen.
 *
 * Beispiel A aus dem Issue: Leistungen zu 19 % und daneben eine Gutschrift ohne Umsatzsteuer. Erwartet wird die
 * Vorsteuer, die die Rechnung ausweist (§ 15 Abs. 1 Satz 1 Nr. 1 UStG): 9,76 €, nicht −9,76 €. Der Aufwand mindert
 * sich um die Gutschrift. Die Nutzlast kommt aus `toFields`, damit die Naht zwischen Auslesung und Speichern mitgeprüft
 * wird und nicht nur die Buchung.
 *
 * Zwei Wege führen vom ausgelesenen Beleg zum gespeicherten: die Beträge je Steuersatz ohne Positionen und die
 * erkannten Belegzeilen als Positionen (#2463, `documents.ts`, `positionenDerEingabe` in `beleg-eingabe.ts`). Beide stehen hier, weil
 * der Positionsweg die Beträge aus dem Vorzeichen je Zeile ableitet und damit die Vorsteuer tragen muss.
 */

/** Beispiel A, wie ein Modell es nach der neuen Anweisung zurückgibt. */
const beispielA: Extraction = {
  lieferant: "Musterlieferant GmbH",
  lieferantUstId: "",
  lieferantIban: null,
  lieferantIbanFundstelle: null,
  empfaenger: null,
  empfaengerUstId: null,
  rechnungsnummer: "VZ-2485",
  belegdatum: "2026-11-21",
  leistungVon: null,
  leistungBis: null,
  faelligAm: null,
  waehrung: "EUR",
  istGutschrift: true,
  betraege: [
    { steuersatz: "19", netto: "51.39", steuer: "9.76", vorzeichen: "plus" },
    { steuersatz: "0", netto: "240.00", steuer: "0.00", vorzeichen: "minus" },
  ],
  brutto: "-178.85",
  // Die erkannten Zeilen des Belegs; sie ergeben je Steuersatz genau die Betragszeilen oben (#1975, #2463).
  positionen: [
    { beschreibung: "Grundpreise", steuersatz: "19", netto: "50.38" },
    { beschreibung: "Verbindungspreise", steuersatz: "19", netto: "1.01" },
    { beschreibung: "Gutschriften", steuersatz: "0", netto: "240.00" },
  ],
  kategorie: "telefon",
  reverseCharge: null,
  hinweis: null,
  keinBeleg: false,
};

describe.skipIf(!testDatabaseUrl)("Gutschrift ohne Steuer neben 19 % bucht die ausgewiesene Vorsteuer (Postgres, #2485)", () => {
  let documents: typeof import("./index.ts");
  let vat: typeof import("../umsatzsteuer/index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("./index.ts");
    vat = await import("../umsatzsteuer/index.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function reset(kontenrahmen: "SKR03" | "SKR04", versteuerung: "ist" | "soll") {
    await leeren(sql)`truncate document_cancellations, document_settlements, vat_returns, write_offs, allocations, bank_transactions, bank_imports,
      bank_accounts, cash_entries, journal_lines, journal_entries, document_splits, document_amounts, documents, year_closings, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen, rechtsform)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY', ${versteuerung}, ${kontenrahmen}, 'einzelunternehmen')`;
  }

  /**
   * Baut die Nutzlast aus der Auslesung, ohne die Beträge abzuschreiben: So prüft der Test die Naht toFields → Speichern.
   * Mit `mitPositionen` gehen die erkannten Belegzeilen als Positionen mit (wie das Formular seit #2463); dann leitet
   * `beleg-eingabe.ts` die Beträge je Satz aus den Positionen ab, und `amounts` trägt nur noch die Steuer laut Beleg.
   */
  async function belegBuchen(mitPositionen = false) {
    const felder = toFields(beispielA);
    const positionen = (felder.positionen ?? []).map((zeile) => ({
      category: felder.category,
      ownAccountId: null,
      taxRate: zeile.taxRate,
      net: zeile.net,
      tax: null,
      description: zeile.description,
      parentId: null,
    }));
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 7, 42]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: "vorzeichen-2485.jpg" });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: felder.supplierName,
        supplierUstId: felder.supplierUstId,
        invoiceNumber: felder.invoiceNumber,
        documentDate: felder.documentDate,
        dueDate: null,
        // Mit Positionen steht die Kategorie in den Positionen, nicht am Beleg
        category: mitPositionen ? null : felder.category,
        payment: "bank",
        note: "",
        privateShare: 0,
        reverseCharge: null,
        currency: felder.currency,
        exchangeRate: null,
        amounts: felder.amounts,
        ...(mitPositionen ? { positions: positionen } : {}),
        ...({ statedGross: felder.statedGross } as Record<string, unknown>),
      } as never),
    );
    await documents.bookDocument(actor, id);
    return id;
  }

  async function saldo(konto: string) {
    const [zeile] = await sql`select coalesce(sum(debit - credit), 0)::int as saldo from journal_lines where account = ${konto}`;
    return zeile?.saldo as number;
  }

  it("SKR03, Ist: Vorsteuer 9,76 € im Soll, Aufwand um die Gutschrift gemindert", async () => {
    await reset("SKR03", "ist");
    await belegBuchen();
    // 1576 ist im SKR03 die abziehbare Vorsteuer; sie steht im Soll, weil Haben sie als Forderung führt.
    expect(await saldo("1576")).toBe(976);
    // Kreditor: Haben schuldet nichts mehr, sondern hat 178,85 € gut (Soll).
    expect(await saldo("1600")).toBe(17_885);
    // 4920 ist das Telefonkonto; die Gutschrift mindert den Aufwand, das Konto steht deshalb im Haben.
    expect(await saldo("4920")).toBe(-18_861);
    const figures = await vat.computeVatFigures({ year: 2026, month: 11 });
    expect(figures.kz66).toBe(976);
    // Keine Buchung mit negativer Vorsteuer, wie das Issue es verlangt.
    expect(figures.inputTax.every((z) => z.tax >= 0)).toBe(true);
  });

  it("SKR04, Soll: dieselbe Vorsteuer im Journal und in der Auswertung", async () => {
    await reset("SKR04", "soll");
    await belegBuchen();
    const figures = await vat.computeVatFigures({ year: 2026, month: 11 });
    expect(figures.kz66).toBe(976);
    expect(figures.inputTax.every((z) => z.tax >= 0)).toBe(true);
    // 1406 ist im SKR04 die abziehbare Vorsteuer.
    expect(await saldo("1406")).toBe(976);
  });

  /*
   * Der Weg über die erkannten Belegzeilen (#2463): `toFields` gibt die Zeilen mit dem Vorzeichen ihrer Betragszeile
   * heraus, das Speichern leitet die Beträge je Satz daraus ab (`beleg-eingabe.ts`) und verteilt die Steuer laut Beleg
   * nach Netto. Trüge diese Ableitung das Vorzeichen nicht (etwa weil die Gutschrift positiv würde), stünde hier eine
   * Vorsteuer mit falschem Vorzeichen oder gar keine.
   */
  it("SKR03, Ist: erkannte Positionen tragen das Vorzeichen bis in Journal und Kz 66", async () => {
    await reset("SKR03", "ist");
    const id = await belegBuchen(true);
    // Die Gutschrift steht als Position mit Minus in der Datenbank, die Leistungszeilen mit Plus.
    const zeilen = await sql`select description, net from document_splits where document_id = ${id} order by description`;
    expect(zeilen.map((zeile) => [zeile.description, zeile.net])).toEqual([
      ["Grundpreise", 5038],
      ["Gutschriften", -24_000],
      ["Verbindungspreise", 101],
    ]);
    // Die Steuer laut Beleg verteilt Haben nach Netto auf die Zeilen; zusammen bleibt es die ausgewiesene Vorsteuer.
    const [steuer] = await sql`select coalesce(sum(tax), 0)::int as tax from document_splits where document_id = ${id}`;
    expect(steuer?.tax).toBe(976);
    // Dieselben Beträge wie beim Weg über `amounts`: Vorsteuer 9,76 € im Soll, keine negative Vorsteuer.
    expect(await saldo("1576")).toBe(976);
    expect(await saldo("1600")).toBe(17_885);
    expect(await saldo("4920")).toBe(-18_861);
    const figures = await vat.computeVatFigures({ year: 2026, month: 11 });
    expect(figures.kz66).toBe(976);
    expect(figures.inputTax.every((z) => z.tax >= 0)).toBe(true);
    // Journal gleicht aus: Soll und Haben der Buchung sind gleich groß.
    const [journal] = await sql`select coalesce(sum(debit), 0)::int as soll, coalesce(sum(credit), 0)::int as haben from journal_lines`;
    expect(journal?.soll).toBe(journal?.haben);
  });
});

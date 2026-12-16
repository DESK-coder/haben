import { formatDecimal } from "@haben/core";
import { describe, expect, it } from "vitest";
import type { Extraction } from "../../../server/modules/belege/extraction-schema.ts";
import { toFields } from "../../../server/modules/belege/extraction-schema.ts";
import type { DocumentFields, DocumentRows } from "./-beleg-felder.ts";
import { positionenAusDetail } from "./-beleg-laden.ts";
import { positionenFuerSpeichern, type PositionState } from "./-beleg-positionen.ts";
import { documentFieldErrors, documentFigures, documentInput, NUR_BEIM_BUCHEN } from "./-beleg-pruefung.ts";
import type { Detail } from "./-beleg-vorschau.tsx";

/*
 * Abrechnung über einen Zeitraum in der Maske (#3005, Weg a): Die Positionen sind die Aufstellung der Kosten des Zeitraums,
 * der Betrag des Belegs ist die Differenz aus Aufwand und Zahlungen. Geprüft wird deshalb getrennt — die Positionen gegen
 * die Kostensumme, der Betrag gegen den Saldo — und keiner der beiden Fälle verlangt, den Betrag von Hand auf die
 * Kostensumme zu setzen. Geprüft wird an der Maske, die aus `toFields` gespeist wird, nicht an abgeschriebenen Zahlen. Alle
 * Beträge sind erfunden.
 */

const antwort: Extraction = {
  lieferant: "Beispiel Wasserwerke",
  lieferantUstId: null,
  empfaenger: null,
  empfaengerUstId: null,
  rechnungsnummer: "WA-2026-4711",
  belegdatum: "2026-09-30",
  faelligAm: null,
  waehrung: "EUR",
  istGutschrift: false,
  // 7 % Wasser, 0 % Abwasser: zusammen der Aufwand des Zeitraums von 346,80 €
  betraege: [
    { steuersatz: "7", netto: "240.00", steuer: "16.80" },
    { steuersatz: "0", netto: "90.00", steuer: "0.00" },
  ],
  brutto: "33.20",
  positionen: [
    { beschreibung: "Wasser", steuersatz: "7", netto: "150.00" },
    { beschreibung: "Wasser Grundpreis", steuersatz: "7", netto: "90.00" },
    { beschreibung: "Abwasser", steuersatz: "0", netto: "90.00" },
  ],
  abrechnung: { aufwand: "346.80", zahlungen: ["380.00"], saldo: "33.20" },
  kategorie: "sonstiges",
  hinweis: null,
};

const felder = {
  ...{ supplierName: "Beispiel Wasserwerke", supplierUstId: "", supplierContactId: null, invoiceNumber: "WA-2026-4711", note: "" },
  ...{ documentDate: "2026-09-30", dueDate: "", serviceFrom: "", serviceTo: "", currency: "EUR", reverseCharge: null },
  ...{ payment: "bank", vorsteuerAnteil: "", erstattetBezahltes: false, teilleistungen13b: false, confirmedRate: null },
  ...{ exchangeRate: "", exchangeRateGeladen: null, exchangeRateDate: "", assetMethod: "linear" },
} as unknown as DocumentFields;

/** Die Maske, wie der Beleg sie nach der Auslesung öffnet: Positionen und Beträge aus `toFields`, der Merker am Beleg */
function maske(auslesung = toFields(antwort), gesamtText?: string) {
  const positionen = positionenAusDetail(
    (auslesung.positionen ?? []).map((p) => ({
      category: "sonstiges" as const,
      ownAccountId: null,
      description: p.description,
      taxRate: p.taxRate,
      net: p.net,
      tax: 0,
      originalNet: null,
    })),
    auslesung.amounts.map((a) => ({ ...a, originalNet: null, originalTax: null })),
    false,
    "netto",
  );
  const data = {
    document: { vorsteuerAbzug: true, abrechnung: auslesung.abrechnung ?? null, gross: auslesung.statedGross ?? 0 },
    privatanteilAmBeleg: false,
    kleinunternehmer: false,
    ohneVorsteuerabzug: false,
  } as unknown as Detail;
  const zeilen = {
    basis: "netto" as const,
    positionen,
    steuerLautBeleg: {},
    zusatzSaetze: [],
    verworfeneSaetze: [],
    vorsteuerAnteile: {},
    gesamt: gesamtText ?? (auslesung.statedGross === null || auslesung.statedGross === undefined ? "" : formatDecimal(auslesung.statedGross)),
  } as unknown as DocumentRows;
  const figures = documentFigures(felder, zeilen, data, false);
  return { data, positionen, zeilen, figures, fehler: documentFieldErrors(felder, zeilen, figures) };
}

/** Kein Feld hält das Buchen an: das ist „ohne Handeingriff buchbar“ */
function blockiert(m: ReturnType<typeof maske>) {
  const alle = [...NUR_BEIM_BUCHEN(m.positionen), ...Object.keys(m.fehler)];
  return alle.filter((key, i) => alle.indexOf(key) === i).filter((key) => m.fehler[key]);
}

describe("Abrechnung in der Maske: Kosten gegen die Kostensumme, Betrag gegen den Saldo (#3005)", () => {
  it("Positionen und Kostensumme stimmen, der Betrag ist der Saldo: buchbar ohne Handeingriff", () => {
    const m = maske();
    // Aufwand 346,80 € in drei Kostenpositionen, Guthaben 33,20 € als Betrag
    expect(m.fehler.rest).toBeNull();
    expect(m.fehler.abrechnung).toBeNull();
    expect(blockiert(m)).toEqual([]);
  });

  it("ergeben die Positionen nicht die Kosten des Zeitraums, nennt die Meldung die Kosten statt des Gesamts", () => {
    const auslesung = toFields(antwort);
    const m = maske(auslesung);
    // Eine Position zu viel: 346,80 € + 12,00 €
    const positionen: PositionState[] = [
      ...m.positionen,
      {
        ...m.positionen[0]!,
        key: 99,
        description: "Zähler",
        taxRate: 0,
        net: 1_200,
        betrag: "12,00",
        parentKey: null,
        prozent: "",
        fest: null,
        privatBetrag: null,
        tax: null,
      },
    ];
    const figures = documentFigures(felder, { ...m.zeilen, positionen } as unknown as DocumentRows, m.data, false);
    const fehler = documentFieldErrors(felder, { ...m.zeilen, positionen } as unknown as DocumentRows, figures);
    expect(fehler.rest).toMatch(/12,00\s€ zu viel verteilt: die Positionen ergeben 358,80\s€, die Kosten des Zeitraums 346,80\s€/);
    // Der Betrag stimmt weiter: nur die eine Probe schlägt an
    expect(fehler.abrechnung).toBeNull();
  });

  it("weicht der Betrag vom Saldo ab, hält „Betrag laut Abrechnung“ an und nennt beide Zahlen", () => {
    const m = maske(toFields(antwort), "34,00");
    expect(m.fehler.abrechnung).toMatch(/Der Betrag ist 34,00\s€, der Saldo laut Abrechnung -33,20\s€/);
    // Die Positionen stimmen weiter, und der Fehler hält das Buchen an
    expect(m.fehler.rest).toBeNull();
    expect(blockiert(m)).toEqual(["abrechnung"]);
  });

  it("ein Betrag mit falschem Vorzeichen und sonst gleicher Zahl weicht ab", () => {
    const m = maske(toFields(antwort), "33,20");
    expect(m.fehler.rest).toBeNull();
    expect(m.fehler.abrechnung).toMatch(/Der Betrag ist 33,20\s€, der Saldo laut Abrechnung -33,20\s€/);
    expect(blockiert(m)).toEqual(["abrechnung"]);
  });

  it("der geänderte Betrag geht als abrechnung.betrag und als belegBetrag in die Eingabe", () => {
    const m = maske(toFields(antwort), "30,00");
    const eingabe = documentInput(felder, m.zeilen, m.figures);
    expect(eingabe.statedGross).toBe(3_000);
    expect(eingabe.abrechnung?.betrag).toBe(3_000);
    expect(m.figures.belegBetrag).toBe(3_000);
  });

  it("ein falsches Vorzeichen übersteht Speichern und Neuladen nicht: die Probe bleibt rot (#3212)", () => {
    // Aufwand 346,80 €, Zahlungen 380,00 €, Guthaben 33,20 €. Jemand trägt 33,20 statt −33,20 ein; die Maske warnt, und
    // ein Entwurf darf so gespeichert werden. Der Merker, der dabei entsteht, wird beim Neuladen wieder zur Maske.
    const vorher = maske(toFields(antwort), "33,20");
    expect(vorher.fehler.abrechnung).toMatch(/Der Betrag ist 33,20\u00a0€, der Saldo laut Abrechnung -33,20\u00a0€/);
    const eingabe = documentInput(felder, vorher.zeilen, vorher.figures);
    // Der Saldo im Merker trägt das Vorzeichen der Abrechnung; der eingetragene Betrag ist positiv
    expect(eingabe.abrechnung?.betrag).toBe(3_320);
    const auslesung = { ...toFields(antwort), abrechnung: eingabe.abrechnung };
    const neu = maske(auslesung, "33,20");
    // Die Richtung kommt aus dem Saldo, nicht aus dem Betrag: Der Fehler steht wieder da und hält das Buchen an
    expect(neu.fehler.rest).toBeNull();
    expect(neu.fehler.abrechnung).toMatch(/Der Betrag ist 33,20\u00a0€, der Saldo laut Abrechnung -33,20\u00a0€/);
    expect(blockiert(neu)).toEqual(["abrechnung"]);
  });

  it("der Flächenanteil rechnet auf der Kostenposition, nicht auf der Differenz", () => {
    // Miete des Zeitraums 1.000,00 € netto, 20 % privat nach Fläche. Die Differenz des Belegs beträgt 10,00 €: 20 % davon
    // wären 2,00 €, 20 % der Kosten sind 200,00 € netto (238,00 € brutto).
    const position: PositionState = {
      key: 1,
      category: "miete",
      ownAccountId: "",
      kost1Id: "",
      kost2Id: "",
      description: "Miete Oktober",
      taxRate: 1900,
      betrag: "1190,00",
      net: 100_000,
      parentKey: null,
      tax: null,
      prozent: "",
      fest: null,
      privatBetrag: null,
      vorschlag: false,
    };
    const anteil: PositionState = {
      key: 2,
      category: "privatentnahme",
      ownAccountId: "",
      kost1Id: "",
      kost2Id: "",
      description: "",
      taxRate: 1900,
      betrag: "",
      net: 0,
      parentKey: 1,
      tax: null,
      prozent: "20",
      fest: null,
      privatBetrag: null,
      flaeche: { business: "80", total: "100" },
      vorschlag: false,
    };
    const gespeichert = positionenFuerSpeichern([position, anteil], "brutto");
    const entnahme = gespeichert.find((p) => p.category === "privatentnahme");
    expect(entnahme?.net).toBe(20_000);
    expect(entnahme?.net).not.toBe(200);
    expect(gespeichert[0]?.net).toBe(80_000);
  });
});

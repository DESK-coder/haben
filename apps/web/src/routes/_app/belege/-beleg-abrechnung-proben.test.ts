import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Extraction } from "../../../server/modules/belege/extraction-schema.ts";
import { toFields } from "../../../server/modules/belege/extraction-schema.ts";
import { abgleichZustand } from "./-beleg-abgleich.ts";
import { AbrechnungProben } from "./-beleg-abrechnung.tsx";
import type { DocumentFields, DocumentRows } from "./-beleg-felder.ts";
import { positionenAusDetail } from "./-beleg-laden.ts";
import { documentFieldErrors, documentFigures } from "./-beleg-pruefung.ts";
import type { Detail } from "./-beleg-vorschau.tsx";
import type { DocumentFormState } from "./-beleg-zustand.ts";

/*
 * Die zwei Proben einer Abrechnung als Anzeige (#3005, Befund B2): Direkt nach dem Öffnen standen beide Kästen grün, während
 * der Live-Status schon „Die Kosten oder der Betrag weichen von der Abrechnung ab" sagte — der Kasten las die Feldprüfung,
 * die vor dem ersten Druck auf „Speichern" zu jedem Feld schweigt, und nannte im grünen Satz die Kostensumme statt der Summe
 * der Positionen. Geprüft wird hier die Anzeige ohne Handeingriff: der sichtbare Kasten und der nur für Screenreader
 * sichtbare Status lesen denselben Stand. Alle Beträge sind erfunden.
 */

/** Aufwand 346,80 € minus Zahlungen 380,00 € = Guthaben 33,20 €; die Kosten stehen in zwei Sätzen */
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
  betraege: [
    { steuersatz: "7", netto: "240.00", steuer: "16.80" },
    { steuersatz: "0", netto: "90.00", steuer: "0.00" },
  ],
  brutto: "33.20",
  positionen: null,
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

/**
 * Die Maske, wie die Abrechnung sie öffnet: die Positionen mit dem Netto aus `netto`, der Betrag wie auf dem Beleg. `zeigen`
 * steht für den Stand der Feldprüfung — nach dem Öffnen sagt sie zu keinem Feld etwas (`zeigen: false`).
 */
function maske(netto: readonly number[], gesamtText: string, zeigen = false, satz = 0, auslesung = toFields(antwort)) {
  const positionen = positionenAusDetail(
    netto.map((betrag) => ({
      category: "sonstiges" as const,
      ownAccountId: null,
      description: "",
      taxRate: satz,
      net: betrag,
      tax: 0,
      originalNet: null,
    })),
    [],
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
    gesamt: gesamtText,
  } as unknown as DocumentRows;
  const figures = documentFigures(felder, zeilen, data, false);
  const fehler = documentFieldErrors(felder, zeilen, figures);
  return {
    ...figures,
    positionen,
    gesamt: gesamtText,
    readOnly: false,
    // So steht das Formular direkt nach dem Öffnen da: kein Feld berührt, die Feldprüfung liefert nichts
    error: (feld: string) => (zeigen ? (fehler[feld] ?? undefined) : undefined),
  } as unknown as DocumentFormState;
}

/** Ein Kasten der Proben: Farbe und Satz, wie der Screenreader ihn liest */
function kasten(f: DocumentFormState, id: "beleg-rest" | "beleg-abrechnung") {
  const html = renderToStaticMarkup(createElement(AbrechnungProben, { f }));
  const treffer = new RegExp(`<div id="${id}"[^>]*?class="([^"]*)"[^>]*>([\\s\\S]*?)</div>`).exec(html);
  if (!treffer) return null;
  return {
    gruen: treffer[1]!.includes("banner-ok"),
    text: treffer[2]!
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  };
}

describe("Abrechnung: Kasten und Live-Status sagen dasselbe (Befund B2)", () => {
  it("ohne ein Feld zu berühren steht der Kasten rot, wo der Status „weichen ab“ sagt", () => {
    // Der Stand aus dem Abnahmelauf: in den Positionen steht der Betrag des Belegs (der Saldo), daneben die Kosten des
    // Zeitraums. 33,20 € gegen 346,80 € sind 313,60 € zu wenig.
    const f = maske([-3_320], "33,20");
    expect(f.rest).toBe(-31_360);
    expect(abgleichZustand(f)).toBe("Die Kosten oder der Betrag weichen von der Abrechnung ab");
    const kosten = kasten(f, "beleg-rest");
    expect(kosten?.gruen).toBe(false);
    // … und er nennt beide Zahlen, die Summe der Positionen und die Kosten des Zeitraums
    expect(kosten?.text).toMatch(/Die Positionen ergeben -33,20\s€, die Kosten des Zeitraums 346,80\s€\./);
  });

  it("stimmen die Positionen mit den Kosten, steht der Kasten grün mit der Summe der Positionen", () => {
    // Der Betrag trägt das Vorzeichen der Abrechnung: ein Guthaben ist negativ.
    const f = maske([34_680], "-33,20");
    expect(f.rest).toBe(0);
    expect(f.restBetrag).toBe(0);
    expect(abgleichZustand(f)).toBe("Kosten und Betrag stimmen mit der Abrechnung");
    const kosten = kasten(f, "beleg-rest");
    expect(kosten?.gruen).toBe(true);
    expect(kosten?.text).toMatch(/Die Positionen ergeben 346,80\s€ wie der Beleg\./);
  });

  it("vier Zeilen zu 19 % stehen gegen die Kostensumme des Belegs, und das Buchen geht auf", () => {
    // Der Beleg nennt 317,53 € Kosten, die vier Zeilen zu 19 % ergeben je Zeile gerundet 317,54 € (alle Beträge erfunden).
    // Stand die Kostensumme auf 317,54 €, meldete die Maske „1 Cent sind noch nicht verteilt“ und das Buchen blieb gesperrt —
    // obwohl der gebuchte Betrag (Steuer je Steuersatz auf der Summe) der des Belegs ist. Beide Seiten rechnen jetzt gleich.
    const beleg: Extraction = {
      ...antwort,
      betraege: [{ steuersatz: "19", netto: "266.83", steuer: "50.70" }],
      brutto: "317.53",
      positionen: [
        { beschreibung: "Arbeitspreis", steuersatz: "19", netto: "41.24" },
        { beschreibung: "Grundpreis", steuersatz: "19", netto: "31.45" },
        { beschreibung: "Messstellenbetrieb", steuersatz: "19", netto: "78.68" },
        { beschreibung: "Zählerwechsel", steuersatz: "19", netto: "115.46" },
      ],
      abrechnung: { aufwand: "317.53", zahlungen: [], saldo: "317.53" },
    };
    const f = maske([4_124, 3_145, 7_868, 11_546], "317.53", false, 1900, toFields(beleg));
    expect(f.abrechnung?.kostensumme).toBe(31_753);
    expect(f.rest).toBe(0);
    expect(abgleichZustand(f)).toBe("Kosten und Betrag stimmen mit der Abrechnung");
    expect(kasten(f, "beleg-rest")?.gruen).toBe(true);
  });

  it("weicht der Betrag vom Saldo ab, ist der zweite Kasten rot statt grün", () => {
    // 34,00 € statt −33,20 €: ohne Vorzeichen wären es nur 80 Cent Differenz, mit Vorzeichen sind es 67,20 €.
    const f = maske([34_680], "34,00");
    expect(f.restBetrag).toBe(6_720);
    expect(abgleichZustand(f)).toBe("Die Kosten oder der Betrag weichen von der Abrechnung ab");
    const betrag = kasten(f, "beleg-abrechnung");
    expect(betrag?.gruen).toBe(false);
    expect(betrag?.text).toMatch(/Der Betrag ist 34,00\s€, der Saldo laut Abrechnung -33,20\s€\./);
  });

  it("ein Betrag mit demselben Betrag und falschem Vorzeichen weicht ab", () => {
    const f = maske([34_680], "33,20");
    expect(f.rest).toBe(0);
    expect(f.restBetrag).toBe(6_640);
    expect(abgleichZustand(f)).toBe("Die Kosten oder der Betrag weichen von der Abrechnung ab");
    expect(kasten(f, "beleg-abrechnung")?.gruen).toBe(false);
  });

  it("nennt die Feldprüfung den Fehler, steht ihr Satz im Kasten", () => {
    const f = maske([-3_320], "-33,20", true);
    const kosten = kasten(f, "beleg-rest");
    expect(kosten?.gruen).toBe(false);
    expect(kosten?.text).toMatch(/sind noch nicht verteilt: die Positionen ergeben/);
    expect(kosten?.text).toContain("Beim Buchen hält Haben hier an.");
    // Der Kasten der Kostenprobe ist das Fokusziel, wenn nur sie den Fehler meldet (#3212)
    const html = renderToStaticMarkup(createElement(AbrechnungProben, { f }));
    expect(html).toMatch(/<div id="beleg-rest"[^>]*tabindex="-1"[^>]*aria-invalid="true"/);
  });

  it("ohne Saldo im Beleg meldet der Live-Status die abweichenden Kosten trotzdem", () => {
    // Der Beleg nennt keinen Saldo; die Betragsprobe ist offen, die Kosten weichen ab (33,20 € statt 346,80 €)
    const ohneSaldo = toFields({ ...antwort, abrechnung: { aufwand: "346.80", zahlungen: ["380.00"], saldo: null } });
    expect(ohneSaldo.abrechnung?.saldo).toBeNull();
    const f = maske([-3_320], "33,20", false, 0, ohneSaldo);
    expect(f.rest).toBe(-31_360);
    expect(abgleichZustand(f)).toBe("Die Kosten oder der Betrag weichen von der Abrechnung ab");
  });
});

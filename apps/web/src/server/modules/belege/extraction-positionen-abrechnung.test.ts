import { formatEuro } from "@haben/core";
import { describe, expect, it } from "vitest";
import { lautBelegAus } from "./laut-beleg.ts";
import { toFields, type Extraction } from "./extraction-schema.ts";

/*
 * Abrechnung über einen Zeitraum mit Kostenzeilen (#3005, Weg a): Der Betrag des Belegs ist die Differenz aus Aufwand und
 * Zahlungen — die Positionen bleiben trotzdem stehen, denn sie sind die Aufstellung der Kosten des Zeitraums. Bis #3062
 * warf `zeilenBrauchbar = !abrechnung` sie weg, sobald das Modell die drei Zeilen erkannte; eine Abrechnung stand mit einer
 * Zeile da, und die Kostenarten fehlten für Auswertung und EÜR. Geprüft wird am Ergebnis von `toFields`, weil dort der
 * Beleg entsteht, der gespeichert wird. Alle Beträge sind erfunden.
 */

/** Antwort des Modells: Kosten je Steuersatz in den Betragszeilen, der Saldo als Gesamtbetrag, dazu die Kostenzeilen */
const antwort = (überschreiben: Partial<Extraction> = {}): Extraction => ({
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
  ...überschreiben,
});

const betrag = (felder: ReturnType<typeof toFields>) => formatEuro(felder.amounts.reduce((summe, a) => summe + a.net + a.tax, 0));

describe("Abrechnung: die Kostenzeilen bleiben die Aufstellung (#3005)", () => {
  it("die Positionen bleiben stehen, der Betrag ist die Differenz", () => {
    const felder = toFields(antwort());
    // Die Aufstellung der Kosten: drei Zeilen mit ihren Kostenarten, nicht eine Zeile
    expect(felder.positionen?.map((p) => p.description)).toEqual(["Wasser", "Wasser Grundpreis", "Abwasser"]);
    expect(felder.positionen?.map((p) => p.net)).toEqual([15_000, 9_000, 9_000]);
    // Betrag = Saldo: Aufwand 346,80 € minus Zahlungen 380,00 € = Guthaben 33,20 €
    expect(betrag(felder)).toBe("-33,20\u00a0€");
    expect(felder.statedGross).toBe(-3_320);
    // Der Merker trägt die drei Zeilen und die Kostensumme, damit die Maske sie nach dem Speichern noch halten kann
    // Der Saldo trägt das Vorzeichen des Rechenwegs: Guthaben negativ, damit die Richtung das Speichern übersteht (#3212)
    expect(felder.abrechnung).toEqual({ aufwand: 34_680, zahlungen: [38_000], saldo: -3_320, kostensumme: 34_680, betrag: -3_320 });
    // Was nach `documents.extraction` geht: drei gelesene Belegzeilen, also zeilen: true (der Befund t_916da06b stand auf false)
    const laut = lautBelegAus({ amounts: felder.amounts, statedGross: felder.statedGross, positionen: felder.positionen });
    expect(laut.zeilen).toBe(true);
  });

  it("ein Cent Rundung je Zeile hält die Aufstellung, statt sie zu verwerfen", () => {
    // Befund t_916da06b, Strom-Schlussrechnung: Das Modell liest je Kostenart das Netto, Haben rechnet die Steuer je Zeile
    // und rundet dabei. Drei Zeilen zu 19 % ergeben 190,40 €, der Beleg nennt 190,39 € Aufwand — die Aufstellung ist
    // trotzdem richtig. Eine fehlende Zeile liegt Größenordnungen darüber und bleibt draußen (Test darunter).
    const felder = toFields(
      antwort({
        betraege: [{ steuersatz: "19", netto: "0.01", steuer: "0.00" }],
        brutto: "0.01",
        positionen: [
          { beschreibung: "Arbeitspreis", steuersatz: "19", netto: "50.00" },
          { beschreibung: "Grundpreis", steuersatz: "19", netto: "50.00" },
          { beschreibung: "Messstellenbetrieb", steuersatz: "19", netto: "60.00" },
        ],
        abrechnung: { aufwand: "190.39", zahlungen: ["190.40"], saldo: "0.01" },
      }),
    );
    expect(felder.positionen?.map((p) => p.description)).toEqual(["Arbeitspreis", "Grundpreis", "Messstellenbetrieb"]);
    expect(felder.warnings.filter((w) => w.startsWith("Die Positionen ergeben"))).toEqual([]);
  });

  it("die Kostensumme rechnet die Steuer je Steuersatz auf der Summe, nicht aus je Zeile gerundeter Steuer", () => {
    // Vier Kostenzeilen zu 19 %, Netto zusammen 266,83 € (alle Beträge erfunden). Je Zeile gerundet ergibt die Steuer 50,71 €
    // (Reihe: 7,84 + 5,98 + 14,95 + 21,94), auf der Summe des Satzes 50,70 € — der Beleg nennt 317,53 €. Die angezeigte
    // Kostensumme stand mit 317,54 € gegen den Beleg, und die Maske meldete deshalb „1 Cent sind noch nicht verteilt“.
    // Gebucht wird die Steuer je Steuersatz auf der Summe (saetzeDerPositionen, beleg-eingabe); die Anzeige muss dieselbe
    // Rechnung führen, sonst widerspricht sie dem Beleg und dem gebuchten Betrag.
    const felder = toFields(
      antwort({
        betraege: [{ steuersatz: "19", netto: "266.83", steuer: "50.70" }],
        brutto: "317.53",
        positionen: [
          { beschreibung: "Arbeitspreis", steuersatz: "19", netto: "41.24" },
          { beschreibung: "Grundpreis", steuersatz: "19", netto: "31.45" },
          { beschreibung: "Messstellenbetrieb", steuersatz: "19", netto: "78.68" },
          { beschreibung: "Zählerwechsel", steuersatz: "19", netto: "115.46" },
        ],
        abrechnung: { aufwand: "317.53", zahlungen: [], saldo: "317.53" },
      }),
    );
    // Die Aufstellung bleibt vollständig, die Gegenprobe ist grün
    expect(felder.positionen?.map((p) => p.net)).toEqual([4_124, 3_145, 7_868, 11_546]);
    expect(felder.warnings.filter((w) => w.startsWith("Die Positionen ergeben"))).toEqual([]);
    // … und die Kostensumme ist die des Belegs, nicht die Summe der je Zeile gerundeten Steuer
    expect(felder.abrechnung?.kostensumme).toBe(31_753);
  });

  it("ergeben die Positionen nicht die Kosten des Zeitraums, fallen sie weg und der Hinweis nennt beide Zahlen", () => {
    // Die eine Zeile fehlt: 240,00 + 60,00 statt 240,00 + 90,00
    const felder = toFields(
      antwort({
        positionen: [
          { beschreibung: "Wasser", steuersatz: "7", netto: "150.00" },
          { beschreibung: "Wasser Grundpreis", steuersatz: "7", netto: "90.00" },
          { beschreibung: "Abwasser", steuersatz: "0", netto: "60.00" },
        ],
      }),
    );
    expect(felder.positionen).toBeUndefined();
    expect(felder.warnings).toContain("Die Positionen ergeben 316,80\u00a0€, der Beleg nennt 346,80\u00a0€ Kosten des Zeitraums");
  });

  it("ohne gelesene Kostenzeilen merkt sich der Beleg den Aufwand als Kostensumme", () => {
    // Das Modell erkennt die Abrechnung, liest aber keine Zeilen: dann gibt es keine Aufstellung, und die Maske hält die
    // Kostensumme am Aufwand des Belegs
    const felder = toFields(antwort({ positionen: null }));
    expect(felder.positionen).toBeUndefined();
    expect(felder.abrechnung?.kostensumme).toBe(34_680);
    expect(felder.abrechnung?.betrag).toBe(-3_320);
  });

  it("ein Storno trägt das Minus auch an den Kostenzeilen", () => {
    // Eine stornierte Abrechnung druckt die Kosten mit Minus; die Zeilen folgen der Kostenzeile, nicht dem Guthaben
    const felder = toFields(
      antwort({
        istGutschrift: false,
        betraege: [
          { steuersatz: "7", netto: "-240.00", steuer: "-16.80", vorzeichen: "minus" },
          { steuersatz: "0", netto: "-90.00", steuer: "0.00", vorzeichen: "minus" },
        ],
        brutto: "-33.20",
        abrechnung: { aufwand: "-346.80", zahlungen: ["-380.00"], saldo: "-33.20" },
      }),
    );
    expect(felder.positionen?.map((p) => p.net)).toEqual([-15_000, -9_000, -9_000]);
    expect(felder.abrechnung?.betrag).toBe(3_320);
  });
});

import { taxOf, type BasisPoints, type Cents } from "@haben/core";
import { decimalToCentsGerundet } from "./betrag-lesen.ts";
import type { Betragszeile } from "./extraction-abrechnung.ts";

/*
 * Belegzeilen aus der Auslesung (#1975) und ihre Gegenprobe (#3005): Jede Zeile muss lesbar sein, und die Zeilen müssen zu
 * dem passen, was der Beleg ausweist. Bei einem gewöhnlichen Beleg sind das die Beträge je Steuersatz; bei einer Abrechnung
 * über einen Zeitraum sind die Beträge die Differenz (Aufwand minus Zahlungen) und die Zeilen die **Kosten des Zeitraums** —
 * dann steht die Summe der Zeilen gegen den Aufwand, nicht gegen den Betrag.
 */

/** Eine Belegzeile, wie das Modell sie liefert: Netto als Dezimaltext, Satz als „19“, „7“ oder „0“ */
export interface GeleseneZeile {
  beschreibung: string;
  steuersatz: string;
  netto: string;
}

/** Eine übernommene Zeile: Netto in Cent, Vorzeichen wie am Beleg */
export interface Belegzeile {
  description: string;
  taxRate: BasisPoints;
  net: Cents;
}

/** Vorzeichen einer Zeile je Steuersatz (das der Betragszeile, sonst das des Belegkopfs) */
export type Zeichen = (rate: BasisPoints) => number;

export interface ZeilenPruefung {
  betrag: (cents: Cents) => string;
  vorzeichen: Zeichen;
  /** Beträge je Satz; ohne Abrechnung prüft die Gegenprobe dagegen */
  amounts: readonly Betragszeile[];
  /**
   * Bei einer Abrechnung: die Kosten des Zeitraums als Bezugsgröße und das Vorzeichen der Kostenzeile. Ein Guthaben oder
   * eine Nachzahlung dreht die Kosten nicht ins Minus, ein Storno schon — deshalb kommt es aus der Kostenzeile selbst.
   */
  abrechnung: { aufwand: Cents; kostenSign: 1 | -1 } | null;
  warnings: string[];
}

/** Brutto einer Zeile: Netto plus die Steuer, die Haben aus dem Satz rechnet */
const brutto = (zeile: Belegzeile): Cents => zeile.net + taxOf(zeile.net, zeile.taxRate);

/**
 * Die Zeilen des Belegs, wenn sie lesbar sind und zu ihm passen; `null`, wenn nicht — dann bleibt es bei den Beträgen je
 * Satz, und ein Hinweis sagt, woran es lag. Eine Abrechnung behält ihre Kostenzeilen: Sie sind die Aufstellung der Kosten
 * des Zeitraums, auch wenn die Beträge des Belegs die Differenz daraus tragen (#3005).
 */
export function belegzeilen(gelesen: readonly GeleseneZeile[] | null | undefined, pruefung: ZeilenPruefung): Belegzeile[] | null {
  const { betrag, vorzeichen, amounts, abrechnung, warnings } = pruefung;
  // Ohne gelesene Zeile gibt es nichts zu prüfen und nichts zu melden: Der Beleg bleibt bei seinen Beträgen je Steuersatz
  if (!gelesen || gelesen.length === 0) return null;
  const zeilen: Belegzeile[] = [];
  for (const zeile of gelesen ?? []) {
    const net = decimalToCentsGerundet(zeile.netto);
    const beschreibung = zeile.beschreibung.trim().slice(0, 200);
    if (net === null || beschreibung === "") {
      warnings.push(`Belegzeile nicht lesbar: ${zeile.beschreibung.slice(0, 60)}`);
      return null;
    }
    if (net.gerundet) warnings.push(`Belegzeile ${beschreibung} mit mehr als zwei Nachkommastellen, auf ${betrag(net.cents)} gerundet`);
    const taxRate = (Number(zeile.steuersatz) * 100) as 1900 | 700 | 0;
    zeilen.push({ description: beschreibung, taxRate, net: mitVorzeichen(net.cents, abrechnung ? abrechnung.kostenSign : vorzeichen(taxRate)) });
  }
  // Eine Abrechnung ohne gelesene Kostenzeile hat keine Aufstellung; sie bleibt bei den Beträgen je Satz
  if (abrechnung) return kostenzeilen(zeilen, abrechnung.aufwand, betrag, warnings) ? zeilen : null;
  return satzweisen(zeilen, amounts, betrag, warnings) ? zeilen : null;
}

/**
 * Stehen die Kostenzeilen für den Aufwand des Zeitraums? Netto und Steuer müssen ihn ergeben; sonst bliebe eine Aufstellung
 * stehen, die dem Beleg widerspricht. Geprüft wird die Summe, nicht jeder Satz: Den Aufwand je Steuersatz druckt der Beleg
 * nicht, und die Betragszeilen sind hier die Differenz.
 *
 * Die Steuer rechnet Haben je Zeile aus dem Netto und rundet dabei auf Cent (#3005): je Zeile bis zu einen halben Cent,
 * in der Summe bis zu `ceil((n+1)/2)` Cent. Ohne diese Toleranz fiel eine vollständige Aufstellung wegen eines Cents weg —
 * je Zeile gerundet lag die Summe einen Cent über den gedruckten Kosten. Ein fehlender Posten liegt um
 * Größenordnungen darüber und bleibt draußen.
 */
function kostenzeilen(zeilen: readonly Belegzeile[], aufwand: Cents, betrag: (cents: Cents) => string, warnings: string[]): boolean {
  if (zeilen.length === 0) return false;
  const summe = Math.abs(zeilen.reduce<Cents>((total, zeile) => total + brutto(zeile), 0));
  const abweichung = Math.abs(summe - aufwand);
  if (abweichung <= Math.max(1, Math.ceil((zeilen.length + 1) / 2))) return true;
  warnings.push(`Die Positionen ergeben ${betrag(summe)}, der Beleg nennt ${betrag(aufwand)} Kosten des Zeitraums`);
  return false;
}

/**
 * Gegenprobe je Steuersatz: Die Zeilen müssen die ausgewiesene Summe ergeben, sonst ist eine Zeile verloren gegangen; und
 * eine Zeile mit einem Satz, den der Beleg nicht ausweist, gehört zu keiner Summe. Ohne diese Prüfung rutschte sie durch
 * (der Vergleich läuft nur über die ausgewiesenen Sätze), der Beleg wäre gespeichert, aber mit einem Satz ohne Betrag
 * nicht buchbar.
 */
function satzweisen(zeilen: readonly Belegzeile[], amounts: readonly Betragszeile[], betrag: (cents: Cents) => string, warnings: string[]): boolean {
  const jeSatz = new Map<number, Cents>();
  for (const zeile of zeilen) jeSatz.set(zeile.taxRate, (jeSatz.get(zeile.taxRate) ?? 0) + zeile.net);
  const passtNicht = amounts
    .filter((a) => (jeSatz.get(a.taxRate) ?? 0) !== a.net)
    .map((a) => `Belegzeilen passen nicht zur Summe bei ${a.taxRate / 100} %: Zeilen ${betrag(jeSatz.get(a.taxRate) ?? 0)}, Beleg ${betrag(a.net)}`);
  const ausgewiesen = new Set(amounts.map((a) => a.taxRate));
  const ohneSatz = zeilen
    .filter((zeile) => !ausgewiesen.has(zeile.taxRate))
    .map((zeile) => `Belegzeile „${zeile.description}“ zu ${zeile.taxRate / 100} % gehört zu keinem ausgewiesenen Steuersatz`);
  warnings.push(...passtNicht, ...ohneSatz);
  return passtNicht.length === 0 && ohneSatz.length === 0;
}

/** `mitVorzeichen` aus extraction-schema.ts: 0 bleibt 0, nie −0 */
function mitVorzeichen(cents: Cents, sign: number): Cents {
  return cents === 0 ? 0 : Math.abs(cents) * Math.sign(sign);
}

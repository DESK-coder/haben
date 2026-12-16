import { formatTaxRate } from "@haben/core";
import { gesamtLautBeleg, restFehlt } from "./-beleg-positionen.ts";
import { saetzeOhnePosition } from "./-beleg-pruefung.ts";
import type { DocumentFormState } from "./-beleg-zustand.ts";

/*
 * Was der Live-Bereich der Summen ansagt (WCAG 4.1.3): den Zustand des Abgleichs ohne Betrag, damit er nur spricht, wenn der
 * Abgleich kippt und nicht bei jeder Ziffer. Bei einer Abrechnung über einen Zeitraum (#3005) sind es zwei Proben — die
 * Positionen gegen die Kosten des Zeitraums und der Betrag gegen den Saldo.
 */

/** Sätze ohne Position, in denen ein Betrag steht; an ihnen hält das Buchen an */
export const saetzeOhnePositionMitBetrag = (f: DocumentFormState) =>
  saetzeOhnePosition(f, Boolean(f.reverseCharge)).filter((satz) => f.steuerLautBeleg[satz]?.trim());

/** Der Stand einer Probe: „stimmt“, „weicht ab“ oder „offen“, solange sich nichts rechnen lässt */
export type ProbeStand = "stimmt" | "weicht ab" | "offen";

/**
 * Die zwei Proben einer Abrechnung (#3005): die Positionen gegen die Kosten des Zeitraums, der Betrag gegen den Saldo.
 * Kasten und Live-Status lesen beide diesen Stand. Vorher las der Kasten die Feldprüfung, die vor dem ersten Druck auf
 * „Speichern“ zu jedem Feld schweigt — er stand deshalb grün, während der Status schon „weicht ab“ sagte (Befund B2).
 */
export function abrechnungProben(f: Pick<DocumentFormState, "abrechnung" | "rest" | "restBetrag">): { kosten: ProbeStand; betrag: ProbeStand } | null {
  const { abrechnung, rest, restBetrag } = f;
  if (!abrechnung) return null;
  return {
    // Ohne rechnende Positionen (etwa ein unlesbarer Betrag) steht keine Probe
    kosten: rest === null ? "offen" : rest === 0 ? "stimmt" : "weicht ab",
    // Ohne Saldo im Beleg gibt es keine zweite Probe, ohne Betrag im Feld noch nichts zu vergleichen
    betrag: abrechnung.saldo === null || restBetrag === null ? "offen" : restBetrag === 0 ? "stimmt" : "weicht ab",
  };
}

/** Zustand des Abgleichs für den Live-Bereich, ohne Betrag; leer, solange nichts zu vergleichen ist */
export function abgleichZustand(f: DocumentFormState): string {
  const { rest, gesamt, error, saetze } = f;
  const fehler = error("gesamt");
  if (fehler) return fehler;
  // Abrechnung über einen Zeitraum (#3005): Kosten und Betrag, getrennt angesagt — aus demselben Stand wie die Kästen
  const proben = abrechnungProben(f);
  if (proben) {
    // Angesagt wird nur, was feststeht: eine Abweichung, auch wenn die andere Probe offen ist (etwa ohne Saldo im Beleg)
    if (proben.kosten === "weicht ab" || proben.betrag === "weicht ab") return "Die Kosten oder der Betrag weichen von der Abrechnung ab";
    if (proben.kosten === "stimmt" && proben.betrag === "stimmt") return "Kosten und Betrag stimmen mit der Abrechnung";
    return "";
  }
  if (!gesamt.trim()) return "Ohne Gesamt vom Beleg prüft Haben nichts nach.";
  if (rest === null || saetze === null) return "";
  // Wie RestBox: Ein Satz ohne Position mit Betrag hält das Buchen an, dann stimmt es nicht
  const ohne = saetzeOhnePositionMitBetrag(f);
  if (rest === 0 && ohne.length > 0) return ohne.map((satz) => `${formatTaxRate(satz)} hat keine Position`).join(", ");
  if (rest === 0) return "Stimmt mit dem Beleg";
  return restFehlt(rest, gesamtLautBeleg(gesamt) ?? 0) ? "Noch nicht alles verteilt" : "Zu viel verteilt";
}

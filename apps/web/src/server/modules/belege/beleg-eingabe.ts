import { betraegeAusPositionen, steuerDerBelegpositionen, positionenInEuro, taxOf, type BasisPoints, type Cents, PRIVATENTNAHME } from "@haben/core";
import { UserError } from "../../errors.ts";
import { abrechnungBetraege, type AbrechnungMerker } from "./extraction-abrechnung.ts";
import { ohnePlatz, positionenAusBeleg, type Belegposition, type NeuePosition } from "./positionen.ts";
import type { PositionInput } from "./splits.ts";

/*
 * Eingabe eines Belegs in Positionen (#1975, docs/adr/belege-positionen.md). Gespeichert werden nur Positionen:
 *
 * - `positions`: Positionen mit Netto in Belegwährung. Die Beträge je Satz folgen daraus (betraegeAusPositionen); die
 *   Steuer je Satz bleibt laut Rechnung korrigierbar (§ 14 Abs. 4 Nr. 8 UStG) und steht dann in `amounts`.
 * - ohne `positions` die Beträge je Satz, wie eingegeben, mit einer Position je Satz ohne Kategorie, etwa im Entwurf.
 *
 * Kategorie, eigenes Konto und Privatanteil am ganzen Beleg nimmt die Eingabe nicht an. Am Beleg stehen sie nur noch bei
 * festgeschriebenem Altbestand, den positionen.ts liest.
 */

type Satzzeile = {
  taxRate: BasisPoints;
  net: Cents;
  tax: Cents;
  vorsteuerAnteil: BasisPoints | null;
  originalNet: Cents | null;
  originalTax: Cents | null;
};

/** Die Eingabe, soweit sie die Kontierung betrifft */
export interface Kontierungseingabe {
  currency: string;
  amounts: Satzzeile[];
  positions: PositionInput[];
}

const fremd = (eingabe: { currency: string }) => eingabe.currency !== "EUR";

/**
 * Beträge je Satz der Eingabe: mit `positions` aus ihnen summiert, die Steuer je Satz aus `amounts`, wenn sie dort für den
 * Satz steht, sonst kaufmännisch aus dem Netto; Vorsteueranteil je Satz aus `amounts`. Bei Fremdwährung gilt das für die
 * Beträge laut Beleg, Euro rechnet euroAmounts mit dem Kurs. Ohne `positions` die Beträge wie eingegeben.
 */
export function betraegeDerEingabe(eingabe: Kontierungseingabe): Satzzeile[] {
  if (eingabe.positions.length === 0) return eingabe.amounts;
  const korrektur = (rate: BasisPoints) => eingabe.amounts.find((a) => a.taxRate === rate);
  const steuer = eingabe.amounts.flatMap((a) => {
    const tax = fremd(eingabe) ? a.originalTax : a.tax;
    return tax === null ? [] : [{ taxRate: a.taxRate, tax }];
  });
  return betraegeAusPositionen(eingabe.positions, steuer).map(({ taxRate, net, tax }) => {
    const vorsteuerAnteil = korrektur(taxRate)?.vorsteuerAnteil ?? null;
    return fremd(eingabe)
      ? { taxRate, net: 0, tax: 0, vorsteuerAnteil, originalNet: net, originalTax: tax }
      : { taxRate, net, tax, vorsteuerAnteil, originalNet: null, originalTax: null };
  });
}

/**
 * Eine Abrechnung über einen Zeitraum gibt es nur in Euro (#3005): Die Differenz wird im Verhältnis der Kosten auf die
 * Steuersätze verteilt, für eine Fremdwährung gäbe es keinen Kurs je Kostenzeile. Beim Speichern und in der Vorschau
 * dieselbe Meldung.
 */
export const ABRECHNUNG_NUR_EURO =
  "Eine Abrechnung über einen Zeitraum gibt es nur in Euro: Die Differenz wird im Verhältnis der Kosten auf die Steuersätze verteilt.";

/** Eine Betragszeile, aus der eine Abrechnung ohne Kostenpositionen die Differenz nehmen kann */
export type AbrechnungsSatz = {
  taxRate: BasisPoints;
  net: Cents;
  tax: Cents;
  vorsteuerAnteil: BasisPoints | null;
};

/**
 * Die Beträge je Satz einer Abrechnung über einen Zeitraum (#3005): die Differenz aus Aufwand und Zahlungen, im Verhältnis
 * der Kostenpositionen geteilt, dazu der Vorsteueranteil je Satz aus der Eingabe. Die Positionen selbst bleiben die
 * Aufstellung der Kosten und tragen keine Beträge des Belegs. Ohne Kostenpositionen (der Beleg nennt nur eine Kostensumme,
 * Auslesung oder gespeicherte Betragszeilen) kommt die Differenz aus diesen Betragszeilen; gibt es auch keine, bleibt sie
 * leer, damit sich der Entwurf speichern lässt und Buchen an der fehlenden Kontierung anhält. Lässt sich die Differenz
 * dagegen nicht aufteilen, bleibt der Beleg stehen, statt eine Aufteilung zu raten.
 */
export function abrechnungAmounts(kosten: readonly NeuePosition[], merker: AbrechnungMerker, gegeben: readonly AbrechnungsSatz[]) {
  const geteilt =
    kosten.length > 0
      ? abrechnungBetraege(
          kosten.map((p) => ({ taxRate: p.taxRate, net: p.net, tax: p.tax })),
          merker,
        )
      : gegeben.length === 0
        ? []
        : abrechnungBetraege(
            gegeben.map(({ taxRate, net, tax }) => ({ taxRate, net, tax })),
            merker,
          );
  if (geteilt === null)
    throw new UserError(
      kosten.length > 0
        ? "Die Differenz der Abrechnung lässt sich nicht auf die Steuersätze der Kostenpositionen aufteilen; bitte Netto und Steuersatz der Positionen prüfen."
        : "Die Differenz der Abrechnung lässt sich nicht aufteilen: Es gibt weder Kostenpositionen noch Beträge, aus denen sie sich auf die Steuersätze verteilen lässt; bitte Netto und Steuersatz der Beträge prüfen.",
    );
  return geteilt.map((a) => ({
    taxRate: a.taxRate,
    net: a.net,
    tax: a.tax,
    vorsteuerAnteil: gegeben.find((g) => g.taxRate === a.taxRate)?.vorsteuerAnteil ?? null,
    originalNet: null,
    originalTax: null,
  }));
}

/**
 * Positionen einer Abrechnung (#3005): Die Beträge des Belegs sind die Differenz aus Aufwand und Zahlungen, nicht die
 * Aufstellung; aus ihnen ist keine Steuer zu verteilen. Jede Position trägt deshalb die Steuer ihres eigenen Netto, eine
 * Entnahme die von ihr angegebene. Ohne sie stünde die Aufstellung ohne Steuer da: Das Speichern wiese eine Fläche ab
 * (Steuer der Entnahme gegen die der Position) und die Buchung könnte den privaten Teil der Vorsteuer nicht abziehen.
 */
export function positionenDerAbrechnung(eingabe: Kontierungseingabe): NeuePosition[] {
  return positionenDerEingabe({ ...eingabe, amounts: [] }, []).map((p, i) => ({ ...p, tax: eingabe.positions[i]?.tax ?? taxOf(p.net, p.taxRate) }));
}

/** Eine mitgeschickte Steuer in Euro ist nur an der Privatentnahme erlaubt. */
function mitSteuer(
  positionen: readonly (Omit<NeuePosition, "tax"> & { tax?: Cents | null; rundungscent?: number })[],
  euro: readonly Satzzeile[],
): NeuePosition[] {
  if (positionen.some((p) => p.tax != null && p.category !== PRIVATENTNAHME)) {
    throw new UserError("Eine eigene Steuer gibt es nur an einer Privatentnahme; die Steuer der übrigen Positionen verteilt Haben.");
  }
  const steuern = steuerDerBelegpositionen(positionen, euro);
  return positionen.map(({ rundungscent: _rundungscent, ...p }, i) => ({ ...p, tax: steuern[i]! }));
}

/** Positionen der Eingabe mit den Euro-Beträgen je Satz (euroAmounts) */
export function positionenDerEingabe(eingabe: Kontierungseingabe, euro: readonly Satzzeile[]): NeuePosition[] {
  if (eingabe.positions.length === 0) {
    return ohnePlatz(positionenAusBeleg({ category: null, ownAccountId: null, privateShare: 0, fremd: fremd(eingabe) }, euro));
  }
  if (fremd(eingabe))
    return positionenInEuro(
      eingabe.positions.map(({ rundungscent: _rundungscent, ...p }) => ({ ...p, originalNet: p.net })),
      euro,
    );
  return mitSteuer(
    eingabe.positions.map((p) => ({ ...p, originalNet: null })),
    euro,
  );
}

/** Offene Belege mit späterem Kurs verwenden dieselbe Aufteilung wie beim Speichern mit bekanntem Kurs. */
export function positionenZumKurs(positionen: readonly Belegposition[], euro: readonly Satzzeile[]): NeuePosition[] {
  return positionenInEuro(ohnePlatz(positionen), euro);
}

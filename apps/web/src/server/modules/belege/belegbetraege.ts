import { type BasisPoints, type Cents, convertForeignAmounts, taxOf } from "@haben/core";
import { DocumentError } from "./document-error.ts";

/**
 * Beträge je Steuersatz (#3080): `document_amounts` trägt je Beleg und Satz genau eine Zeile (unique index
 * `document_amounts_rate`). Wer aus den Positionen kommt, bringt je Position eine Zeile mit — eine Abrechnung teilt
 * ihre Differenz auf jede Kostenposition, ein Dauerbeleg mit Fläche stellt neben die Position ihre Entnahme. Hier
 * werden Netto und Steuer je Satz addiert; die Reihenfolge bleibt die des ersten Auftretens, und die Summe ändert
 * sich nicht. Die Aufstellung selbst bleibt in den Positionen (`document_splits`) stehen.
 */
export function betraegeJeSatz(betraege: readonly { taxRate: BasisPoints; net: Cents; tax: Cents }[]): { taxRate: BasisPoints; net: Cents; tax: Cents }[] {
  const jeSatz = new Map<BasisPoints, { taxRate: BasisPoints; net: Cents; tax: Cents }>();
  for (const a of betraege) {
    const seen = jeSatz.get(a.taxRate);
    jeSatz.set(a.taxRate, seen ? { ...seen, net: seen.net + a.net, tax: seen.tax + a.tax } : { taxRate: a.taxRate, net: a.net, tax: a.tax });
  }
  return [...jeSatz.values()];
}

/** Bis 2^53 sind Cent in JavaScript genau (#2587): umgerechnete Beträge (kleiner Kurs) dürfen ihn nicht sprengen */
const MAX_EURO_CENTS = Number.MAX_SAFE_INTEGER;

/**
 * Euro-Beträge je Zeile: in Euro wie eingegeben, bei Fremdwährung mit dem Kurs umgerechnet.
 * Ohne Kurs bleiben die Euro-Beträge 0; der Beleg ist dann noch nicht buchbar.
 * Die Steuer nach § 13b und beim innergemeinschaftlichen Erwerb steht nicht auf der Rechnung, der Empfänger berechnet
 * sie aus dem Netto (§ 13b Abs. 5, § 13 Abs. 1 Nr. 6 UStG); deshalb rechnet sie der Server wie bei Fremdwährung selbst.
 */
export function euroAmounts(input: {
  currency: string;
  exchangeRate: string | null;
  reverseCharge: string | null;
  amounts: { taxRate: number; net: number; tax: number; originalNet: number | null; originalTax: number | null; vorsteuerAnteil?: number | null }[];
}) {
  if (input.currency === "EUR") {
    return input.amounts.map((a) => ({
      taxRate: a.taxRate,
      net: a.net,
      tax: input.reverseCharge ? taxOf(a.net, a.taxRate) : a.tax,
      originalNet: null,
      originalTax: null,
      vorsteuerAnteil: a.vorsteuerAnteil ?? null,
    }));
  }
  const originals = input.amounts.map((a) => ({
    taxRate: a.taxRate,
    originalNet: a.originalNet ?? 0,
    originalTax: a.originalTax ?? 0,
    vorsteuerAnteil: a.vorsteuerAnteil ?? null,
  }));
  if (!input.exchangeRate) return originals.map((o) => ({ ...o, net: 0, tax: 0 }));
  const euro = convertForeignAmounts(originals, input.exchangeRate, Boolean(input.reverseCharge));
  if (euro.some((e) => Math.abs(e.net) > MAX_EURO_CENTS || Math.abs(e.tax) > MAX_EURO_CENTS)) {
    throw new DocumentError("Der umgerechnete Betrag ist zu groß. Stimmt der Kurs (1 EUR = … Fremdwährung)?", { felder: ["exchangeRate"] });
  }
  return originals.map((o, i) => ({ ...o, net: euro[i]!.net, tax: euro[i]!.tax }));
}

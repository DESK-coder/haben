import type { PlanKostenart, PlanWert } from "./bwa-plan.ts";
import type { Cents } from "./money.ts";

/*
 * Gespeicherte Zeilen eines Plans (#1611): je Kostenart und Herkunft eine Zeile mit einem Betrag je Monat. Eine Kostenart
 * setzt sich aus mehreren Herkünften zusammen, etwa Miete aus dem Dauerbeleg und der Rest nach dem Vorjahr.
 */

/** Woher ein Planbetrag kommt; „hand“ ersetzt in seinen Monaten alle anderen */
export const PLAN_HERKUENFTE = ["vorjahr", "dauerbeleg", "wiederkehrend", "afa", "darlehen", "hand"] as const;
export type PlanHerkunft = (typeof PLAN_HERKUENFTE)[number];

export interface PlanZeile {
  kostenart: PlanKostenart;
  herkunft: PlanHerkunft;
  /**
   * Dauerbeleg, Vorlage, Anlage oder Darlehen dahinter; mehrere je Kostenart und Herkunft möglich. Einmaliges aus dem Vorjahr
   * trägt seinen Beleg, seine Anlage oder den Kontakt, der Rest des Vorjahres null. Von Hand immer null.
   */
  herkunftId: string | null;
  bezeichnung: string;
  /** Beträge der Basis vor dem Regler, je Monat; null ohne Basis */
  basis: Cents[] | null;
  /** Je Monat des Wirtschaftsjahres; null nur bei „hand“: Dort gilt die Vorbelegung */
  betraege: (Cents | null)[];
  /** Warum die Zeile nicht zählt, etwa eine einmalige Anschaffung; null = sie zählt */
  ausgenommen: string | null;
}

/** Ein Planbetrag mit den Herkünften, aus denen er besteht */
export interface PlanWertMitHerkunft extends PlanWert {
  herkuenfte: PlanHerkunft[];
}

/** Der geltende Betrag je Kostenart und Monat: von Hand, sonst die Summe der übrigen Herkünfte */
export function planWerte(zeilen: readonly PlanZeile[], monate: readonly string[]): PlanWertMitHerkunft[] {
  const zaehlende = zeilen.filter((zeile) => zeile.ausgenommen === null);
  return [...new Set(zaehlende.map((zeile) => zeile.kostenart))].flatMap((kostenart) =>
    monate.flatMap((monat, i) => {
      const teile = zaehlende.flatMap((zeile) => {
        const betrag = zeile.betraege[i];
        return zeile.kostenart === kostenart && betrag != null ? [{ herkunft: zeile.herkunft, betrag }] : [];
      });
      const vonHand = teile.filter((teil) => teil.herkunft === "hand");
      const geltende = vonHand.length > 0 ? vonHand : teile;
      if (geltende.length === 0) return [];
      const betrag = geltende.reduce((summe, teil) => summe + teil.betrag, 0);
      return [{ kostenart, monat, betrag, herkuenfte: [...new Set(geltende.map((teil) => teil.herkunft))] }];
    }),
  );
}

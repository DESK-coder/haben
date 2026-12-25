import { EXPENSE_CATEGORIES, guvArt, type Kontenrahmen } from "@haben/core";
import type { DatevExportEntry, DatevExportLine } from "./datev-export.ts";

/*
 * KOST1 und KOST2 im DATEV-Buchungssatz: je ein Feld für Konto und Gegenkonto zusammen (Buchungsstapel, Felder 37 und 38).
 * https://developer.datev.de/de/file-formats/details/datev-format/format-description/booking-batch
 */

type Seite = Pick<DatevExportLine, "account" | "kost1" | "kost2">;

/** Eine Kennung pro Satz mit bis zu 36 Wortzeichen oder Leerzeichen */
export function kostenstellencode(
  dimension: "KOST1" | "KOST2",
  soll: string | null | undefined,
  haben: string | null | undefined,
  beschreibung: string,
): string | null {
  if (soll && haben && soll !== haben) {
    throw new Error(`Buchung „${beschreibung}“: Verschiedene ${dimension}-Kennungen auf Konto und Gegenkonto passen nicht in denselben DATEV-Satz.`);
  }
  const code = soll || haben || null;
  if (code && (code.length > 36 || /[^\w ]/.test(code))) {
    throw new Error(`Buchung „${beschreibung}“: ${dimension} „${code}“ ist keine gültige DATEV-Kennung.`);
  }
  return code;
}

/**
 * Ob ein Aufwands- oder Ertragskonto ohne Kennung im gemeinsamen Satz die der anderen Seite bekäme (#3991). Bei
 * Forderung, Bank und Steuer schadet das nicht, sie zählen je Kostenstelle nicht. „Hardware“ steht auf dem GWG-Konto und
 * zählt dort als Aufwand wie in der Auswertung je Kostenstelle, außer in den Buchungen einer Anlage: Dort ist es Bestand.
 */
export function bekaemeFremdeKennung(kontenrahmen: Kontenrahmen, { anlage }: DatevExportEntry, soll: Seite, haben: Seite): boolean {
  const zaehlt = ({ account }: Seite) => guvArt(kontenrahmen, account) !== null || (!anlage && account === EXPENSE_CATEGORIES.hardware[kontenrahmen]);
  const fremd = (ohne: Seite, mit: Seite) => zaehlt(ohne) && ((!ohne.kost1 && !!mit.kost1) || (!ohne.kost2 && !!mit.kost2));
  return fremd(soll, haben) || fremd(haben, soll);
}

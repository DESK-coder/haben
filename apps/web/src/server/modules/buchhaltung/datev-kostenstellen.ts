import type { Kontenrahmen } from "@haben/core";
import { splitEntry } from "@haben/import";
import type { Posting } from "./ledger.ts";

/**
 * DATEV führt pro Buchungssatz je ein Feld für KOST1 und KOST2 (37/38).
 * https://developer.datev.de/de/file-formats/details/datev-format/format-description/booking-batch
 * Gibt den Grund zurück, wenn sich die Buchung mit diesen Kostenstellen nicht exportieren lässt.
 */
export function datevKostenstellenProblem(firma: { kontenrahmen: Kontenrahmen }, buchung: Pick<Posting, "date" | "description" | "lines">): string | null {
  if (!buchung.lines.some((zeile) => zeile.kost1 || zeile.kost2)) return null;
  try {
    splitEntry({ ...buchung, voucher: "", locked: false }, firma.kontenrahmen);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "Die Aufteilung mit Kostenstellen lässt sich nicht nach DATEV exportieren.";
  }
}

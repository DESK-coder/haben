import { type BankCsvFile, type BankCsvMapping, findSavedHeader, initialMapping } from "@haben/import/bank-zuordnung";

export type ZuordnungStart = { headerRow: number; mapping: BankCsvMapping; saved: boolean };

/** Übernimmt das anfangs gewählte Konto, sobald die Kontenliste eintrifft, solange der Nutzer nicht selbst wählte. */
export function kontoNachladen(konto: string, vorgabe: string, konten: readonly { id: string }[], manuellGeaendert: boolean): string {
  if (manuellGeaendert || !vorgabe || !konten.some((k) => k.id === vorgabe)) return konto;
  return vorgabe;
}

/**
 * Start-Zuordnung für den Dialog `BankCsvZuordnung`: Übernimmt ein nachträglich geladenes `csvMapping` am Konto
 * (etwa nach `router.invalidate()` direkt nach dem ersten Import), solange der Nutzer im Dialog noch nichts von Hand
 * geändert hat.
 */
export function zuordnungNachladen(
  bisher: ZuordnungStart | null,
  records: BankCsvFile["records"],
  stored: BankCsvMapping | null,
  bearbeitet: boolean,
): ZuordnungStart {
  if (bearbeitet && bisher) return bisher;
  if (bisher && (!stored || findSavedHeader(records, stored.header) < 0)) return bisher;
  return initialMapping(records, stored);
}

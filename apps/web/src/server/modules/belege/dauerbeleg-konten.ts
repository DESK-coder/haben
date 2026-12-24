import type { DauerbelegBetrag, DauerbelegPosition } from "@haben/core";
import type { Tx } from "../../db/index.ts";
import { UserError } from "../../errors.ts";
import { documentOwnAccountProblems, ownAccountAssignmentProblem } from "../eigene-konten/index.ts";
import { sperreEigeneKonten } from "./positionen.ts";

// Eigene Sachkonten an den Positionen eines Dauerbelegs (#3673): beim Speichern geprüft wie am Beleg, beim Lauf übernommen

/** Beim Speichern dieselben Regeln wie am Beleg; ein archiviertes Konto nur, wenn die Vorlage es schon hatte (`bisher`) */
export async function pruefeVorlagenKonten(tx: Tx, zeilen: readonly DauerbelegBetrag[], bisher: readonly DauerbelegBetrag[]): Promise<void> {
  // Erst sperren, dann prüfen: Ein gleichzeitiges Löschen des Kontos wartet und sieht danach die Vorlage
  await sperreEigeneKonten(tx, zeilen);
  const [problem] = await documentOwnAccountProblems(
    tx,
    zeilen.map(({ ownAccountId = null, category }) => ({ ownAccountId, category })),
    bisher.map((z) => z.ownAccountId ?? null),
  );
  if (problem) throw new UserError(problem);
}

/**
 * Positionen für den Beleg zum Termin, gesperrt vor dem ersten Audit-Eintrag wie jedes Schreiben von Positionen. Ein
 * archiviertes Konto bleibt; eines aus einem anderen Kontenrahmen als dem der Firma fällt weg, der Beleg trägt dann nur die
 * Kategorie: Haben könnte darauf nicht buchen, und ein abgebrochener Lauf ließe den Termin liegen.
 */
export async function mitEigenenKonten(tx: Tx, positionen: readonly DauerbelegPosition[]): Promise<(DauerbelegPosition & { ownAccountId: string | null })[]> {
  await sperreEigeneKonten(tx, positionen);
  const ergebnis = [];
  for (const position of positionen) {
    const ownAccountId = position.ownAccountId ?? null;
    const passt = (await ownAccountAssignmentProblem(tx, ownAccountId, position.category, ownAccountId)) === null;
    ergebnis.push({ ...position, ownAccountId: passt ? ownAccountId : null });
  }
  return ergebnis;
}

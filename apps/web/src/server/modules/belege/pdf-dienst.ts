import { sha256Of } from "@speicherstadt/gobd-kern/dateispeicher";
import { createPdfReader, isPdfError, PdfError, type PdfReader, type PdfSource } from "@speicherstadt/pdf";
import { SEITEN_HOECHSTENS } from "../../../lib/belegseiten.ts";
import { env } from "../../env.ts";
import { belegseiten } from "./belegseiten-merker.ts";
import { ersteSeite, type Vorschaubild, vorschaubilder } from "./vorschaubild.ts";

/** Mehr Wörter hat keine Belegseite; darüber fehlt der Rest in der Textebene */
const WOERTER_HOECHSTENS = 5000;

/**
 * Prozessweit statt je Modul: Im Build bringen Nitro-Plugins und SSR-Bundle je eine eigene Kopie dieser Datei mit (wie
 * db/index.ts). Leser, Merker und Kontingent eines Nutzers gehören zu allen Aufrufwegen.
 */
const LESER = Symbol.for("haben.belegseiten");
const prozessweit = globalThis as { [LESER]?: { leser: PdfReader; fuerNutzer: ReturnType<typeof belegseiten>; bild: Vorschaubild; ende: AbortController } };

/** Der gebaute Server nennt den Einstieg des Prozesses in PDF_WORKER_PATH, im Entwicklungsserver startet der Baustein seinen eigenen. */
export function pdfDienst() {
  const vorhanden = prozessweit[LESER];
  if (vorhanden) return vorhanden;
  const einstieg = env().PDF_WORKER_PATH;
  const pdfLeser = createPdfReader({
    maxPages: SEITEN_HOECHSTENS,
    maxWords: WOERTER_HOECHSTENS,
    ...(einstieg ? { workerCommand: [process.execPath, einstieg] } : {}),
  });
  const fuerNutzer = belegseiten(pdfLeser);
  // Auch die Aufträge vor dem Leser gehören zu diesem Dienst. Sie dürfen ihn beim Herunterfahren nicht neu starten.
  const ende = new AbortController();
  const bild = vorschaubilder((quelle) => ersteSeite(pdfLeser, quelle, ende.signal));
  prozessweit[LESER] = { leser: pdfLeser, fuerNutzer, bild, ende };
  return prozessweit[LESER];
}

/**
 * Beendet den Prozess, der PDFs liest, und lehnt ab, was noch wartet, damit der Server sich beenden kann: Jeder
 * laufende und wartende Auftrag hielte ihn sonst am Leben, bis zur Zeitgrenze des Lesers je Auftrag.
 */
export function schliesseBelegseiten(): void {
  prozessweit[LESER]?.ende.abort();
  prozessweit[LESER]?.leser.close();
  delete prozessweit[LESER];
}

/** Bild und Text eines Belegs nutzen denselben Schlüssel. Das Zeitlimit zählt auch beim Warten auf den Leser. */
export async function mitPdf<T>(pdf: Uint8Array, dauer: number, lesen: (leser: PdfReader, quelle: PdfSource, signal: AbortSignal) => Promise<T>): Promise<T> {
  const { leser, ende } = pdfDienst();
  const quelle = { key: sha256Of(pdf), load: () => pdf };
  const zeitlimit = AbortSignal.timeout(dauer);
  const signal = AbortSignal.any([ende.signal, zeitlimit]);
  try {
    return await lesen(leser, quelle, signal);
  } catch (error) {
    if (isPdfError(error) && error.code === "aborted") throw new PdfError(zeitlimit.aborted ? "timeout" : "closed");
    throw error;
  }
}

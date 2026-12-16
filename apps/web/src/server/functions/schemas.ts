import { notFound } from "@tanstack/react-router";
import { z } from "zod";
import { ERSTES_JAHR, LETZTES_JAHR } from "../../lib/jahre.ts";

/** Geschäftsjahr in Eingaben der Server Functions und Download-Routen */
export const yearSchema = z.number().int().min(ERSTES_JAHR).max(LETZTES_JAHR);

/** Höchstens so viele Jahre rechnet ein freier Zeitraum der BWA; jedes Jahr ist eine ganze EÜR aus dem Journal */
const HOECHSTENS_JAHRE = 3;

const datum = z.iso.date().refine((d) => Number(d.slice(0, 4)) >= ERSTES_JAHR && Number(d.slice(0, 4)) <= LETZTES_JAHR, "Jahr außerhalb des Bereichs");

/** Zeitraum der BWA in den Server Functions und im Export (/api/auswertungen/bwa/<format>) */
export const zeitraumSchema = z
  .object({ von: datum, bis: datum })
  .refine((z) => z.von <= z.bis, "Der Zeitraum endet vor seinem Beginn")
  .refine((z) => Number(z.bis.slice(0, 4)) - Number(z.von.slice(0, 4)) < HOECHSTENS_JAHRE, `Höchstens ${HOECHSTENS_JAHRE} Kalenderjahre`);

/** Id aus der Adresse einer Detailseite: Eine kaputte Adresse ist eine Seite, die es nicht gibt, kein Eingabefehler */
export function detailId(id: string): string {
  if (!z.uuid().safeParse(id).success) throw notFound();
  return id;
}

/** Suche einer Liste in Positionen und Texten (#2075); so lang wie das Suchfeld der Belegliste annimmt */
export const textSucheSchema = z.object({ suche: z.string().max(200) });

/** Stand eines Entwurfs beim Festschreiben und beim Speichern davor (draft-version.ts) */
export const draftVersionSchema = z.string().regex(/^[0-9a-f]{32}$/);

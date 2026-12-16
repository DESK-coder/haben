import { getRouteApi } from "@tanstack/react-router";

/**
 * Heutiger Tag in Deutschland (JJJJ-MM-TT) aus dem Kontext des App-Layouts, für Vorgaben und Grenzen von Datumsfeldern
 * und Texte. Der Tag kommt vom Server (`getAuthState`), damit Server und Browser beim Rendern denselben Tag nehmen.
 *
 * Nicht für Werte, die zu einer Berechnung im Loader passen müssen (Fristen, Mahnungen, Zeiträume): Der Kontext wird nur
 * beim Seitenwechsel neu geholt, nicht bei geänderten Suchparametern (`lib/anmeldestatus.ts`). Dort bleibt `today` aus
 * dem Loader, der mit demselben Tag gerechnet hat.
 */
export function useHeute(): string {
  return getRouteApi("/_app").useRouteContext({ select: (kontext) => kontext.heute });
}

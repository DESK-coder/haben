import type { getBetriebeBericht } from "../../server/functions/reports.ts";
import { Kost1Ansicht, type Kost1Texte } from "./-auswertungen-kost1.tsx";

type Bericht = NonNullable<Awaited<ReturnType<typeof getBetriebeBericht>>>;

const TEXTE: Kost1Texte = {
  titel: "Betriebe",
  gruppe: "Betrieb",
  ueberschrift: "Ertrag und Aufwand je Betrieb",
  erklaerung:
    "Nach Buchungsdatum, aus der KOST1-Kennung jeder Buchungszeile; das ist nicht der Gewinn der EÜR nach Zufluss. Zeilen ohne KOST1 stehen getrennt und gehören zum Betrieb für Buchungen ohne KOST1. Alle Zeilen zusammen ergeben das Gesamtergebnis.",
  gesamt: "Gesamtergebnis",
  buchungenLabel: "Seiten der Betriebsbuchungen",
};

/** Bericht je Betrieb (#484): Ertrag, Aufwand und Ergebnis je Betrieb und gesamt, mit Durchstieg zu den Buchungszeilen */
export function BetriebeAnsicht({ data, jahr, monat, betrieb, seite }: { data: Bericht; jahr: number; monat?: number; betrieb?: string; seite: number }) {
  return (
    <Kost1Ansicht<string>
      data={data}
      texte={TEXTE}
      jahr={jahr}
      monat={monat}
      gruppe={betrieb}
      seite={seite}
      suche={({ gruppe, ...angaben }) => ({ betriebe: "ja", betrieb: gruppe, ...angaben })}
    />
  );
}

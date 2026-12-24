import { trefferRang, vergleicheRang } from "./matching-verteilen.ts";
import { GRUND_BETRAG_EXAKT, GRUND_DATUM } from "./matching-gruende.ts";
import { type MatchTransaction, type OpenItem, suggestMatches } from "./matching.ts";

/* Bankumsätze zu einem Beleg, bevor er gebucht ist (#3876); im Bankabgleich sucht umgekehrt der Umsatz seinen Beleg. */

const HOECHSTENS = 3;
/** So viele Tage nach dem Belegdatum gilt eine Zahlung als passend, wenn Haben nach dem Jahr fragt */
const ZAHLUNG_NACH_TAGEN = 60;

export interface BelegUmsatz<T> {
  umsatz: T;
  gruende: string[];
  /** Außer dem Betrag passt nichts, auch das Datum nicht: oft Zufall */
  nurBetrag: boolean;
  /** Tage vom Belegdatum bis zur Buchung, negativ bei einer Zahlung davor */
  tage: number;
}

export interface BelegUmsaetze<T> {
  treffer: BelegUmsatz<T>[];
  /** Belegdatum mit dem Jahr des einzigen passenden Umsatzes, wenn das eingetragene Jahr nicht passt */
  belegdatum: string | null;
}

/**
 * Höchstens drei Umsätze mit genau dem Betrag des Belegs, der beste zuerst, bewertet wie im Bankabgleich. Ist der Beleg
 * privat oder bar bezahlt, muss mehr passen als Betrag und Datum: Der Umsatz widerspricht dann der Angabe im Formular.
 */
export function belegUmsaetze<T extends MatchTransaction>(beleg: OpenItem, umsaetze: readonly T[], payment: "bank" | "privat" | "kasse"): BelegUmsaetze<T> {
  const passende = umsaetze
    .flatMap((umsatz) => {
      const [vorschlag] = suggestMatches(umsatz, [beleg], 1);
      if (!vorschlag?.reasons.includes(GRUND_BETRAG_EXAKT)) return [];
      const weitere = vorschlag.reasons.some((grund) => grund !== GRUND_BETRAG_EXAKT && grund !== GRUND_DATUM);
      if (payment !== "bank" && !weitere) return [];
      const treffer = { umsatz, gruende: vorschlag.reasons, nurBetrag: vorschlag.reasons.length === 1, tage: tageNach(beleg.date, umsatz.bookingDate) };
      return [{ treffer, rang: [...trefferRang(umsatz, vorschlag), umsatz.bookingDate] }];
    })
    .sort((a, b) => vergleicheRang(a.rang, b.rang))
    .map(({ treffer }) => treffer);
  const [einziger] = passende;
  return {
    treffer: passende.slice(0, HOECHSTENS),
    belegdatum: payment === "bank" && einziger && passende.length === 1 ? jahrVomUmsatz(beleg.date, einziger.umsatz.bookingDate) : null,
  };
}

/**
 * Belegdatum mit dem Jahr der Zahlung (oder dem davor, über den Jahreswechsel), wenn sie dann vom selben Tag bis 60 Tage
 * danach liegt. null, wenn das eingetragene Jahr schon passt oder keines: Auslesungen machen aus „26“ gern ein anderes Jahr.
 */
export function jahrVomUmsatz(belegdatum: string, buchung: string): string | null {
  if (passt(belegdatum, buchung)) return null;
  const jahr = Number(buchung.slice(0, 4));
  return [jahr, jahr - 1].map((j) => `${j}${belegdatum.slice(4)}`).find((datum) => gibtEs(datum) && passt(datum, buchung)) ?? null;
}

const tageNach = (von: string, bis: string) => (Date.parse(`${bis}T00:00:00Z`) - Date.parse(`${von}T00:00:00Z`)) / 86_400_000;

function passt(belegdatum: string, buchung: string): boolean {
  const tage = tageNach(belegdatum, buchung);
  return tage >= 0 && tage <= ZAHLUNG_NACH_TAGEN;
}

/** Der 29. Februar fehlt in den meisten Jahren; Date machte daraus den 1. März */
function gibtEs(datum: string): boolean {
  const zeit = Date.parse(`${datum}T00:00:00Z`);
  return !Number.isNaN(zeit) && new Date(zeit).toISOString().startsWith(datum);
}

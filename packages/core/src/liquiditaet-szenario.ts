import { addDays, naechsterWerktag } from "./holidays.ts";
import type { LiquiditaetsPosten } from "./liquiditaet.ts";
import type { Cents } from "./money.ts";
import type { Bundesland } from "./steuernummer.ts";

/*
 * Szenario der Liquiditätsvorschau (#2539): „Kunde zahlt N Tage später“. Es verschiebt nur die Posten vor dem Rechnen des
 * Verlaufs, gespeichert wird nichts. Die Tage kommen auf den Termin der Vorschau obendrauf, also auch auf den erwarteten
 * Zahltag aus dem Zahlungsverhalten (#2759).
 */

/** Höchstens ein Jahr: Weiter reicht kein Horizont */
export const SZENARIO_TAGE_MAX = 365;
/** Vorschläge der Seite */
export const SZENARIO_TAGE = [14, 30, 60] as const;
export const SZENARIO_TAGE_STANDARD = 30;

export interface Szenario {
  /** ID des Kontakts oder alle Kunden */
  kunde: string;
  tage: number;
}
export const ALLE_KUNDEN = "alle";

/** Tag, an dem die Umsatzsteuer eines verschobenen Postens entsteht */
function steuerTag(steuer: NonNullable<LiquiditaetsPosten["steuer"]>, zahltag: string): string {
  if (!steuer.mitZahlung) return steuer.datum;
  return steuer.spaetestens && steuer.spaetestens < zahltag ? steuer.spaetestens : zahltag;
}

/** Die Posten mit den späteren Zahlungen des Kunden; alle übrigen bleiben, wie sie sind */
export function verschiebePosten(posten: readonly LiquiditaetsPosten[], { kunde, tage }: Szenario, bundesland: Bundesland | null): LiquiditaetsPosten[] {
  return posten.map((p) => {
    if (!p.kunde || (kunde !== ALLE_KUNDEN && p.kunde.id !== kunde)) return p;
    const datum = naechsterWerktag(addDays(p.datum, tage), bundesland);
    return { ...p, datum, sicherheit: "geschaetzt", ...(p.steuer ? { steuer: { ...p.steuer, datum: steuerTag(p.steuer, datum) } } : {}) };
  });
}

/** Kunden mit verschiebbaren Posten, für die Auswahl, nach Namen */
export function szenarioKunden(posten: readonly LiquiditaetsPosten[]): { id: string; name: string }[] {
  return [...new Map(posten.flatMap((p) => (p.kunde ? [[p.kunde.id, p.kunde] as const] : []))).values()].sort((a, b) => a.name.localeCompare(b.name, "de"));
}

/** Eingänge, die das Szenario über das Ende des Horizonts hinaus verschiebt: Sie fehlen im Stand am Ende */
export interface NachDemEnde {
  anzahl: number;
  betrag: Cents;
}

/** `verschoben` sind dieselben Posten in derselben Reihenfolge, wie `verschiebePosten` sie liefert */
export function nachDemEnde(posten: readonly LiquiditaetsPosten[], verschoben: readonly LiquiditaetsPosten[], bis: string): NachDemEnde {
  const hinaus = posten.filter((p, i) => p.datum <= bis && verschoben[i]!.datum > bis);
  return { anzahl: hinaus.length, betrag: hinaus.reduce((summe, p) => summe + p.betrag, 0) };
}

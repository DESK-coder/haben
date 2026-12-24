import type { JournalZeile } from "./journal-kennzahlen.ts";
import { ACCOUNTS, type Kontenrahmen } from "./posting.ts";
import { DATEV_13B_OHNE_SATZ } from "./ust-verrechnung.ts";

/*
 * Selbst geschuldete Steuer (§ 13b UStG, innergemeinschaftlicher Erwerb) in den Zeilen einer Belegbuchung. Der Lieferant
 * bekommt sie nicht, sie geht mit der Voranmeldung ans Finanzamt: In der EÜR ist sie keine Ausgabe des Belegs.
 */

/** Steuerschlüssel der Bemessungsgrundlage bei selbst geschuldeter Steuer (§ 13b, innergemeinschaftlicher Erwerb) */
const SELBST_GESCHULDET: ReadonlySet<string> = new Set(["RC13bEU", "RC13bDrittland", "RC13bInland", "IGE19", "IGE7"]);

/** Eine Buchung mit selbst geschuldeter Steuer (§ 13b, innergemeinschaftlicher Erwerb) */
export const mitSelbstGeschuldeterSteuer = (zeilen: readonly Pick<JournalZeile, "taxCode">[]) =>
  zeilen.some((z) => z.taxCode !== null && SELBST_GESCHULDET.has(z.taxCode));

/**
 * Je Zeile, ob sie selbst geschuldete Steuer trägt (§ 13b, Erwerb): die Umsatzsteuer, die Vorsteuer daraus, beide auch
 * geparkt, und ihr nicht abziehbarer Teil (keineVSt). In der EÜR ist nichts davon Ausgabe des Belegs.
 */
export function selbstGeschuldeteSteuerzeilen(kontenrahmen: Kontenrahmen, zeilen: readonly Pick<JournalZeile, "account" | "taxCode">[]): boolean[] {
  const a = ACCOUNTS[kontenrahmen];
  const datev13b = DATEV_13B_OHNE_SATZ[kontenrahmen];
  const konten = new Set<string>([
    a.ustRc,
    a.ustRcNochNichtEntstanden,
    datev13b.ust,
    ...Object.values(a.ustIge),
    a.vorsteuerRc,
    datev13b.vorsteuer,
    ...Object.values(a.vorsteuerIge),
  ]);
  const selbstGeschuldet = mitSelbstGeschuldeterSteuer(zeilen);
  return zeilen.map(
    (z) => konten.has(z.account) || (z.account === a.vorsteuerNochNichtAbziehbar && z.taxCode === "VSt13b") || (selbstGeschuldet && z.taxCode === "keineVSt"),
  );
}

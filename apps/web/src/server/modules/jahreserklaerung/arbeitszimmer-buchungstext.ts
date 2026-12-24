/*
 * Die Texte der Arbeitszimmer-Zeilen aus den Beschreibungen der Positionen (#3577, #3616). Reine Rechnung ohne Datenbank; die
 * Beträge dazu liest arbeitszimmer-belege.ts.
 */

type Beschrieben = { description: string };

/** Erste nicht-leere Beschreibung einer Liste, ohne umschließende Leerzeichen, sonst leer */
export const ersteBeschreibung = (texte: readonly (string | null | undefined)[]): string => {
  const text = texte.find((t) => (t ?? "").trim() !== "");
  return (text ?? "").trim();
};

/** Strom setzt in jeder nicht-leeren Kostenbeschreibung ein Strom-Wort voraus. Andere Versorgungsgüter schließen Strom auch im Dateinamen oder beim Lieferanten aus (#3725). */
const STROM_WORTE = ["strom", "arbeitspreis", "grundpreis", "messstellenbetrieb", "zählerwechsel", "netzentgelt", "leistungspreis", "kwh"];
// Brennstoffe zählen wie Gas und Heizung als anderes Gut: „Arbeitspreis Pellets“ und „Grundpreis Holz“ sind keine Strom-Abrechnung
const KEIN_STROM = ["gas", "wasser", "heizöl", "heizung", "fernwärme", "nahwärme", "heizkosten", "dampf", "pellets", "holz", "kohle", "briketts"];

export function einzelneArt(positionen: readonly Beschrieben[], herkunft: string): readonly [string, string] | undefined {
  const texte = positionen.map((p) => p.description.trim().toLowerCase()).filter((text) => text !== "");
  if (texte.length === 0) return undefined;
  // Nur reines Abwasser vor Wasser erkennen. „Wasser/Abwasser“ bleibt ein gemeinsamer Wasserposten (#3590, #3668).
  if (texte.every((text) => text.includes("abwasser") && !text.replaceAll("abwasser", "").includes("wasser"))) return ["abwasser", "Abwasser"];
  const jedes = (woerter: readonly string[], text: string) => woerter.some((wort) => text.includes(wort));
  if (texte.every((text) => jedes(["wasser"], text))) return ["wasser", "Frischwasser"];
  if (texte.every((text) => jedes(STROM_WORTE, text) && !jedes(KEIN_STROM, text)) && !jedes(KEIN_STROM, herkunft)) return ["strom", "Strom"];
  return undefined;
}

/** Die Richtung eines Abrechnungsbelegs nach seinem Saldo (#3577): negativ Gutschrift, positiv Nachzahlung, 0 keine */
export function richtungAus(abrechnung: { saldo: number | null; betrag: number }): "Gutschrift" | "Nachzahlung" | null {
  const saldo = abrechnung.saldo ?? abrechnung.betrag;
  if (saldo === 0) return null;
  return saldo < 0 ? "Gutschrift" : "Nachzahlung";
}

/**
 * Der Buchungstext eines Abrechnungsbelegs (#3577): Gebucht wird der Saldo aus Aufwand und Zahlungen, nicht eine Kostenaufstellung. Der Text
 * nennt deshalb die Richtung und die Art des Belegs, nicht die erste Kostenposition — deren Reihenfolge stammt aus der Auslesung („Hausmeister“
 * bei einer Gutschrift über dreizehn Posten). Negativ ist eine Gutschrift („Ihr Guthaben“), positiv eine Nachzahlung; die Art kommt aus den
 * Beschreibungen der Kostenpositionen. Ohne Saldo entscheidet das Vorzeichen des Betrags; bei Null bleibt die erste Positionsbeschreibung,
 * denn dann trägt der Beleg keine Buchung, die den Text braucht.
 */
export function abrechnungsText(abrechnung: { saldo: number | null; betrag: number }, positionen: readonly Beschrieben[], herkunft: string): string {
  const richtung = richtungAus(abrechnung);
  if (richtung === null) return ersteBeschreibung(positionen.map((p) => p.description));
  return `${richtung} ${einzelneArt(positionen, herkunft)?.[1] ?? "Betriebskosten und Heizung"}`;
}

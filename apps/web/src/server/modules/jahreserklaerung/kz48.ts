import { paragraph4Nummer, paragraph4NummerAusVorschrift, paragraph4NummerText, steuerfreiEinordnung, type Cents, type Paragraph4Nummer } from "@haben/core";
import type { RevenueSource } from "../umsatzsteuer/index.ts";

export interface Kz48Gesperrt {
  /** Rechnungsnummer, „Kasse“ bei einer Bareinnahme ohne Rechnung oder der Monat bei Buchungen ohne Rechnung */
  quelle: string;
  /** Befreiungsgrund der Rechnung bzw. der Text der Bareinnahme */
  text: string;
  betrag: Cents;
  /** nummer: keine lesbare oder zuordenbare Nummer; hilfsumsatz: § 4 Nr. 8 a–h, 9 a, 10 (UStAE 19.3 Abs. 2) */
  grund: "nummer" | "hilfsumsatz";
}

export interface Kz48Ergebnis {
  /** Summen in Cent; der Aufrufer bringt sie wie die anderen Bemessungsgrundlagen auf volle Euro */
  zeile46: Cents;
  zeile47: Cents;
  /** Nummern der Zeile 47 aufsteigend nach Nummer, dann Buchstabe, als Text fürs Feld E3104501 („8 i, 14, 21“) */
  nummern: string;
  zeile49: Cents;
  vorschrift49: string;
  gesperrt: Kz48Gesperrt[];
}

type Saldo = { nummer: Paragraph4Nummer; betrag: Cents };

function zeilenwerte(salden: Map<string, Saldo>) {
  // Nach einer Neuzuordnung gehört die aufgehobene Vorschrift nur bei einem Restbetrag ins Textfeld.
  // Eine Aufhebung einer Vorjahresleistung behält hier ihren negativen Betrag und ihre Nummer.
  const reste = [...salden.values()].filter((s) => s.betrag !== 0);
  const nummern = reste
    .map((s) => s.nummer)
    .sort((a, b) => a.nummer - b.nummer || paragraph4NummerText(a).localeCompare(paragraph4NummerText(b)))
    .map(paragraph4NummerText)
    .join(", ");
  return { betrag: reste.reduce((summe, s) => summe + s.betrag, 0), nummern };
}

/** Kz 48 aus Rechnungen und Direktbuchungen. Was sich im Journal keiner Quelle zuordnen lässt, bleibt gesperrt. */
export function kz48Einordnen(months: readonly { kz48: Cents; kz48Kleinunternehmer: Cents; revenue: readonly RevenueSource[] }[], year: number): Kz48Ergebnis {
  const vermietung: Cents[] = [];
  const salden = { 47: new Map<string, Saldo>(), 49: new Map<string, Saldo>() };
  const gesperrt: Kz48Gesperrt[] = [];
  for (const source of months.flatMap((m) => m.revenue)) {
    if (source.treatment !== "steuerfrei") continue;
    const nummer = source.exemptionProvision ? paragraph4NummerAusVorschrift(source.exemptionProvision) : paragraph4Nummer(source.exemptionReason ?? "");
    const einordnung = steuerfreiEinordnung(nummer, source.ancillary);
    if ("zeile" in einordnung) {
      if (einordnung.zeile === 46) {
        vermietung.push(source.base);
        continue;
      }
      const zeile = salden[einordnung.zeile];
      const text = paragraph4NummerText(einordnung.nummer);
      zeile.set(text, { nummer: einordnung.nummer, betrag: (zeile.get(text)?.betrag ?? 0) + source.base });
      continue;
    }
    gesperrt.push({
      quelle: source.type === "kasse" ? "Kasse" : source.number,
      text: source.type === "kasse" ? source.customer : (source.exemptionReason ?? ""),
      betrag: source.base,
      grund: einordnung.gesperrt,
    });
  }
  months.forEach((month, i) => {
    const ausQuellen = month.revenue.filter((r) => r.treatment === "steuerfrei").reduce((s, r) => s + r.base, 0);
    // Umsätze als Kleinunternehmer zählt die Voranmeldung in Kz 48 (#1268); in die Zeilen 46/47/49 (§ 4 UStG) gehören sie nicht
    const rest = month.kz48 - month.kz48Kleinunternehmer - ausQuellen;
    if (rest !== 0) gesperrt.push({ quelle: `Buchungen ohne Rechnung ${String(i + 1).padStart(2, "0")}/${year}`, text: "", betrag: rest, grund: "nummer" });
  });
  const z47 = zeilenwerte(salden[47]);
  const z49 = zeilenwerte(salden[49]);
  return {
    zeile46: vermietung.reduce((s, b) => s + b, 0),
    zeile47: z47.betrag,
    nummern: z47.nummern,
    zeile49: z49.betrag,
    // Im Vordruck steht vor E3104901 nur „nach §“, vor E3104501 schon „nach § 4 Nummer“.
    vorschrift49: z49.nummern ? `4 Nr. ${z49.nummern}` : "",
    gesperrt,
  };
}

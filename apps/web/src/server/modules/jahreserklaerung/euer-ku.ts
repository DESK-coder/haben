import { gesamtumsatzForYear, nativeTurnoverItems } from "../auswertungen/index.ts";
import { db } from "../../db/index.ts";
import { kleinunternehmerForMonth } from "../stammdaten/index.ts";

/**
 * EÜR 2025 und 2026, Zeile 13: nicht steuerbare Umsätze und Abzüge nach § 19 Abs. 2 nur nachrichtlich.
 * https://www.elster.de/eportal/helpGlobal?themaGlobal=help_euer_ufa_77_2025
 * Zu den importierten EU-Umsätzen mit ausgewiesener Steuer aus Zeile 12 kommen die belegten Zahlungen aus den Nebenbüchern.
 * Im Gesamtumsatz sind die Journalimporte ungeklärt, sie zählen dort nicht als ausgeschlossene Umsätze.
 */
export async function kleinunternehmerAbzuege(year: number, ausImporten = 0): Promise<number | undefined> {
  const ku = await Promise.all(Array.from({ length: 12 }, (_, i) => kleinunternehmerForMonth(year, i + 1)));
  if (!ku.some(Boolean)) return undefined;
  // Für Altjahre nur belegte nicht steuerbare Zahlungen aus den Nebenbüchern übernehmen.
  // Die ab 2025 geltenden Abzüge vom §-19-Gesamtumsatz gelten hier nicht.
  // https://www.elster.de/elsterweb/helpGlobal?themaGlobal=help_euer_ufa_77_2024 (Zeile 13)
  const items =
    year < 2025
      ? (await nativeTurnoverItems(year, db)).filter((item) => item.classification?.kind === "not_turnover" && item.nonTaxableIncome)
      : (await gesamtumsatzForYear(year)).items.filter((item) => item.decision === "excluded");
  let summe = ausImporten;
  for (const item of items) {
    if (!item.occurredOn?.startsWith(`${year}-`) || !ku[Number(item.occurredOn.slice(5, 7)) - 1]) continue;
    if (item.net === null || item.basisSource === "unknown") continue;
    // Vor dem KU-Wechsel mit Umsatzsteuer ausgeführte Leistungen bleiben in Zeilen 15/17 (Anleitung, Zeile 12).
    if (item.gross !== null && item.gross !== item.net) continue;
    // Nur ausdrücklich belegte nicht steuerbare Betriebseinnahmen; not_turnover allein umfasst auch Einlagen/Darlehen. Der
    // Verkauf einer Anlage steht nicht in Zeile 12, sondern in Zeile 19 (#2022), also auch nicht in Zeile 13.
    if (["section4", "foreign"].includes(item.classification?.kind ?? "") || (item.classification?.kind === "not_turnover" && item.nonTaxableIncome))
      summe += item.net;
  }
  return summe || undefined;
}

import type { Cents } from "@haben/core";
import type { XmlNode } from "./erklaerung.ts";
import type { UstErklaerungFigures } from "./ust-erklaerung.ts";
import { wholeEuros } from "./xml.ts";

const kz = (wert: Cents | undefined) => wert ?? 0;

/**
 * Steuerfreie Umsätze: mit Vorsteuerabzug die Kz 41 und 43. Die Summenzeile E3104201 (Kz 237) ist Pflicht, sobald eine
 * Zeile darin angegeben ist (USt_30415), und die Summe der übermittelten, auf volle Euro abgeschnittenen Zeilen (USt_30345):
 * bis 2024 mit der Ausfuhr (E3103801), ab 2025 nur noch § 4 Nr. 2 bis 7 (E3103902). Quelle: ERiC-Jahresdokumentation E50
 * 2024 bis 2026 (ERiC 44.3.6.0, Datenarten/ElsterErklaerung/USt/Jahresdokumentation).
 * Ohne Vorsteuerabzug stehen die zum Gesamtumsatz gehörenden Umsätze separat unter Ges_Ums (ERiC 45.2.6.0,
 * E50-Schema 2023–2026). Die bis 2024 geforderte Summe E3104601 zählt nur die Zeilen 46 und 47.
 */
export function ust2aStfrei(f: UstErklaerungFigures, year: number): XmlNode | false {
  const ausfuhr = kz(f.kz43) - kz(f.kz43Nr2bis7);
  const nr2bis7 = kz(f.kz43Nr2bis7);
  const weitere = ausfuhr !== 0 || nr2bis7 !== 0;
  const summe = Number(wholeEuros(nr2bis7)) + (year <= 2024 ? Number(wholeEuros(ausfuhr)) : 0);
  const mit = kz(f.kz41) !== 0 || weitere;
  const gesamtumsatz = kz(f.kz48Zeile49) !== 0;
  const uebrige = kz(f.kz48Zeile46) !== 0 || kz(f.kz48Zeile47) !== 0;
  return (
    (mit || uebrige || gesamtumsatz) && [
      "Ums_stfrei",
      [
        [
          "Tabelle",
          [
            mit && [
              "Mit_VoSt_Abz",
              [
                kz(f.kz41) !== 0 && ["Ig_Lfg", [["E3103301", wholeEuros(f.kz41!)]]],
                weitere && [
                  "Ums_stfrei_weit",
                  [
                    ausfuhr !== 0 && ["E3103801", wholeEuros(ausfuhr)],
                    nr2bis7 !== 0 && ["E3103901", f.kz43Nr2bis7Vorschrift || "4 Nr. 2 bis 7"],
                    nr2bis7 !== 0 && ["E3103902", wholeEuros(nr2bis7)],
                    (year <= 2024 || nr2bis7 !== 0) && ["E3104201", `${summe}`],
                  ],
                ],
              ],
            ],
            (uebrige || gesamtumsatz) && [
              "Ohne_VoSt_Abz",
              [
                uebrige && [
                  "Nicht_Ges_Ums",
                  [
                    kz(f.kz48Zeile46) !== 0 && ["E3104401", wholeEuros(f.kz48Zeile46!)],
                    kz(f.kz48Zeile47) !== 0 && ["E3104501", f.kz48Zeile47Nummern ?? ""],
                    kz(f.kz48Zeile47) !== 0 && ["E3104502", wholeEuros(f.kz48Zeile47!)],
                    // Bis 2024 die Summe der Zeilen 46 und 47 aus den jeweils abgeschnittenen Werten
                    year <= 2024 && ["E3104601", `${Number(wholeEuros(f.kz48Zeile46 ?? 0)) + Number(wholeEuros(f.kz48Zeile47 ?? 0))}`],
                  ],
                ],
                gesamtumsatz && [
                  "Ges_Ums",
                  [
                    ["E3104901", f.kz48Zeile49Vorschrift ?? ""],
                    ["E3104902", wholeEuros(f.kz48Zeile49!)],
                  ],
                ],
              ],
            ],
          ],
        ],
      ],
    ]
  );
}

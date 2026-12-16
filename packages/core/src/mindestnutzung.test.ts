import { describe, expect, it } from "vitest";
import { positionenAusSaetzen } from "./beleg-positionen.ts";
import { privatanteilAbspalten } from "./document-split.ts";
import type { ExpenseCategory } from "./kontenplan.ts";
import { saetzeOhneVorsteuerabzug, vorsteuerabzugProblem } from "./vorsteuerabzug.ts";

const betrag = { taxRate: 1900, net: 10_000, tax: 1_900 };
const teile = (category: ExpenseCategory, privat: number) => privatanteilAbspalten([{ ...betrag, category }], 1, privat);

describe("Unternehmerische Mindestnutzung eines Gegenstands (§ 15 Abs. 1 Satz 2 UStG, #2078)", () => {
  it.each(["hardware", "wareneinkauf", "anlage"] as const)("zieht bei %s unter 10 Prozent Nutzung auch vom Rest nichts ab", (category) => {
    expect([...saetzeOhneVorsteuerabzug(teile(category, 90.01))]).toEqual([1900]);
    expect([...saetzeOhneVorsteuerabzug(teile(category, 90))]).toEqual([]);
  });

  it.each(["telefon", "internet", "geraeteMiete", "beratung"] as const)("teilt %s auch bei 95 Prozent privat auf", (category) => {
    expect([...saetzeOhneVorsteuerabzug(teile(category, 95))]).toEqual([]);
  });

  it("prüft Gutschriften wie Rechnungen, auch bei aufgerundeter Entnahme an der Grenze", () => {
    const split = (privat: number) => positionenAusSaetzen("hardware", privat, [{ taxRate: 1900, net: -10_004, tax: -1_901 }]);
    // 90 % von 119,05 € = 107,145 €, gerundet 107,15 €.
    expect([...saetzeOhneVorsteuerabzug(split(90))]).toEqual([]);
    expect([...saetzeOhneVorsteuerabzug(split(95))]).toEqual([1900]);
  });

  it("prüft den einzelnen Gegenstand und lässt andere Sätze und eigenständige Entnahmen in Ruhe", () => {
    const positionen = [...teile("hardware", 95), { ...betrag, category: "telefon" }];
    expect(vorsteuerabzugProblem(positionen, null)).toMatch(/eigenen Beleg/);
    expect(vorsteuerabzugProblem(positionen, null, () => 0)).toBeNull();
    expect(vorsteuerabzugProblem([...teile("hardware", 95), { ...betrag, category: "literatur", taxRate: 700 }], null)).toBeNull();
    expect([...saetzeOhneVorsteuerabzug(teile("hardware", 95).map((p) => ({ ...p, parentId: null })))]).toEqual([]);
  });

  it.each(["13b", "erwerb"])("hält selbst geschuldete Steuer bei %s nur unterhalb der Mindestnutzung an", (art) => {
    expect(vorsteuerabzugProblem(teile("hardware", 95), art)).toMatch(/10 %/);
    expect(vorsteuerabzugProblem(teile("hardware", 90), art)).toBeNull();
    expect(vorsteuerabzugProblem(teile("telefon", 95), art)).toBeNull();
  });

  it("erkennt die auf Brutto und Steuer gerundeten 90 Prozent auch in Fremdwährung", () => {
    // 119,35 × 90 % = 107,42 brutto, 19,06 × 90 % = 17,15 Steuer. Die Differenz ist 90,27, nicht 90,26.
    const teile = (anteil: number) => positionenAusSaetzen("hardware", anteil, [{ taxRate: 1900, net: 0, tax: 0, originalNet: 10_029, originalTax: 1_906 }]);
    expect([...saetzeOhneVorsteuerabzug(teile(90))]).toEqual([]);
    expect([...saetzeOhneVorsteuerabzug(teile(95))]).toEqual([1900]);
  });

  it("entscheidet in Belegwährung, auch wenn der Eurokurs noch fehlt", () => {
    const positionen = positionenAusSaetzen("hardware", 95, [{ taxRate: 1900, net: 0, tax: 0, originalNet: 10_000, originalTax: 1_900 }]);
    expect([...saetzeOhneVorsteuerabzug(positionen)]).toEqual([1900]);
  });
});

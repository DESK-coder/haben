import { describe, expect, it } from "vitest";
import { abrechnungPrivatteil, type Abrechnungsposition } from "./abrechnung-privatanteil.ts";

/*
 * Privatanteil einer Abrechnung über einen Zeitraum (#3005, docs/adr/privatanteil-rundung.md): Die Entnahme gilt für die
 * Differenz und wird je Steuersatz einmal aus der Summe gerundet, nicht je Kostenposition (#3035). Alle Beträge sind
 * erfunden.
 */
describe("Privatanteil einer Abrechnung", () => {
  const position = (über: Partial<Abrechnungsposition> = {}): Abrechnungsposition => ({
    category: "miete",
    taxRate: 1900,
    net: 6_471,
    tax: 1_229,
    ...über,
  });

  it("rundet 13 Positionen à 77,00 € einmal je Steuersatz statt je Position (#3035)", () => {
    // 18,75 % privat: aus der Summe 1.001,00 € sind 187,69 € Entnahme (157,73 € netto, 29,96 € Steuer). Je Position
    // gerundet wären es 187,72 € (157,82 € netto, 29,90 € Steuer), also 3 ct zu viel Entnahme und 6 ct zu wenig Steuer.
    const positionen = Array.from({ length: 13 }, (_, i) => [
      position({ net: 5_258, tax: 999 }),
      position({
        category: "privatentnahme",
        net: 1_213,
        tax: 230,
        parentId: 2 * i + 1,
        allocation: { kind: "area", business: 13, total: 16 },
      }),
    ]).flat();
    const amounts = [{ taxRate: 1900 as const, net: 13 * 6_471, tax: 13 * 1_229 }];
    expect(abrechnungPrivatteil(amounts, positionen)).toEqual({
      verschieden: false,
      privatteil: [{ rate: 1900, base: 15_773, tax: 2_996 }],
    });
  });

  it("rechnet eine Betrag-Entnahme als Verhältnis am Brutto (B2), nicht Netto und Steuer getrennt (#3035)", () => {
    // Anteil 200/600 = 1/3, nicht als Prozentsatz mit zwei Stellen darstellbar: Gesamt 3,17 € + 0,83 € Steuer, privat
    // 1,83 € + 0,17 €. Aus der Differenz 100,00 € + 19,00 € Steuer sind ein Drittel brutto 39,67 €: Steuer 6,33 €,
    // Netto 33,34 €. Getrennt gerundet wären es 33,33 € + 6,33 €.
    const positionen = [position({ net: 317, tax: 83 }), position({ category: "privatentnahme", net: 183, tax: 17, parentId: 1 })];
    const amounts = [{ taxRate: 1900 as const, net: 10_000, tax: 1_900 }];
    expect(abrechnungPrivatteil(amounts, positionen)).toEqual({
      verschieden: false,
      privatteil: [{ rate: 1900, base: 3_334, tax: 633 }],
    });
  });

  it("hält bei verschiedenen Privatanteilen an", () => {
    const positionen = [
      position({ net: 600, tax: 114 }),
      position({ category: "privatentnahme", net: 400, tax: 76, parentId: 1 }),
      position({ net: 900, tax: 171 }),
      position({ category: "privatentnahme", net: 100, tax: 19, parentId: 3 }),
    ];
    expect(abrechnungPrivatteil([{ taxRate: 1900 as const, net: 10_000, tax: 1_900 }], positionen)).toEqual({ verschieden: true });
  });
});

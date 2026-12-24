import { describe, expect, it } from "vitest";
import { planWerte, type PlanZeile } from "./bwa-plan-zeilen.ts";

const MONATE = ["2026-11-01", "2026-12-01"];
const zeile = (over: Partial<PlanZeile> = {}): PlanZeile => ({
  kostenart: "raum",
  herkunft: "vorjahr",
  herkunftId: null,
  bezeichnung: "",
  basis: null,
  betraege: [10_000, 20_000],
  ausgenommen: null,
  ...over,
});

describe("planWerte (#1611)", () => {
  it("addiert die Herkünfte einer Kostenart je Monat und nennt sie", () => {
    const miete = zeile({ herkunft: "dauerbeleg", herkunftId: "miete", betraege: [80_000, 0] });
    const strom = zeile({ herkunft: "dauerbeleg", herkunftId: "strom", betraege: [5_000, 5_000] });
    expect(planWerte([zeile(), miete, strom], MONATE)).toEqual([
      { kostenart: "raum", monat: "2026-11-01", betrag: 95_000, herkuenfte: ["vorjahr", "dauerbeleg"] },
      { kostenart: "raum", monat: "2026-12-01", betrag: 25_000, herkuenfte: ["vorjahr", "dauerbeleg"] },
    ]);
  });

  it("nimmt von Hand nur in den geänderten Monaten, auch eine 0", () => {
    const hand = zeile({ herkunft: "hand", betraege: [0, null] });
    expect(planWerte([zeile(), hand], MONATE)).toEqual([
      { kostenart: "raum", monat: "2026-11-01", betrag: 0, herkuenfte: ["hand"] },
      { kostenart: "raum", monat: "2026-12-01", betrag: 20_000, herkuenfte: ["vorjahr"] },
    ]);
  });

  it("lässt Ausgenommenes weg und hält Kostenarten getrennt", () => {
    const einmalig = zeile({ ausgenommen: "einmalige Anschaffung" });
    expect(planWerte([einmalig, zeile({ kostenart: "kfz", betraege: [700, 800] })], MONATE).map((w) => [w.kostenart, w.betrag])).toEqual([
      ["kfz", 700],
      ["kfz", 800],
    ]);
  });

  it("gibt für einen Monat ohne Betrag keinen Wert zurück", () => {
    const hand: PlanZeile = { kostenart: "raum", herkunft: "hand", herkunftId: null, bezeichnung: "", basis: null, betraege: [500, null], ausgenommen: null };
    expect(planWerte([hand], ["2026-11-01", "2026-12-01"])).toEqual([{ kostenart: "raum", monat: "2026-11-01", betrag: 500, herkuenfte: ["hand"] }]);
  });
});

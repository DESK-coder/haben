import { describe, expect, it } from "vitest";
import { wieInDerEuer } from "./arbeitszimmer-aufstellung-zeilen.ts";

describe("Anteile der Arbeitszimmer-Zeilen an einer Zahlung", () => {
  const zeilen = [
    { index: 0, linie: 4_000, anteil: 1_001 },
    { index: 2, linie: 6_000, anteil: 1_501 },
  ];

  it("legt einen Rundungsrest zur Anlage EÜR auf die größte Zeile", () => {
    expect([...wieInDerEuer(zeilen, 2_501, 3)]).toEqual([
      [0, 1_001],
      [2, 1_500],
    ]);
  });

  it("lässt eine größere Abweichung stehen, damit der Abgleich mit der Anlage EÜR sie meldet", () => {
    expect([...wieInDerEuer(zeilen, 7_502, 3)]).toEqual([
      [0, 1_001],
      [2, 1_501],
    ]);
  });
});

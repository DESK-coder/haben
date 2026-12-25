import { describe, expect, it } from "vitest";
import { form43Anteile, form43KostenartZeile, form43Zeile, type BwaQuelle } from "./bwa.ts";
import { planKostenartForm43 } from "./bwa-plan-kostenart.ts";
import { EUER_LABELS, type EuerLineKey } from "./euer.ts";
import { EXPENSE_CATEGORIES } from "./index.ts";
import { PAUSCHALE_KONTEN } from "./index.ts";

/* Kostenart je Zeile der EÜR (#1611): Der Plan landet in derselben Zeile der Form 43 wie das Ist, aus dem er kommt. */

const ZEILEN = [
  ...Object.keys(EUER_LABELS),
  ...Object.keys(EXPENSE_CATEGORIES).map((k) => `ausgabe:${k}`),
  ...Object.keys(PAUSCHALE_KONTEN).map((k) => `pauschale:${k}`),
] as EuerLineKey[];
const UST = ["umsatzsteuer", "ustErstattung", "vorsteuer", "ustZahlung"];

describe.each(["SKR03", "SKR04"] as const)("Kostenart für den Plan (%s)", (kontenrahmen) => {
  it("jede Zeile der EÜR ohne Umsatzsteuer steht im Plan dort, wo sie im Ist steht", () => {
    const falsch = ZEILEN.flatMap((euerZeile) => {
      const zeile = form43Zeile(kontenrahmen, euerZeile);
      const kostenart = planKostenartForm43({ zeile, euerZeile, kontenrahmen });
      // Den Buchwert der Abgänge plant niemand; er kommt als Einmaliges und nur zur Ansicht zum neutralen Aufwand
      const erwartet = UST.includes(zeile) ? null : zeile === "buchwertAnlagenabgang" ? "sonstigeAufwendungen" : zeile;
      const ist = kostenart && form43KostenartZeile(kostenart);
      return ist === erwartet ? [] : [`${euerZeile}: ${ist} statt ${erwartet}`];
    });
    expect(ZEILEN.length).toBeGreaterThan(40);
    expect(falsch).toEqual([]);
  });

  it("trennt, was Form 43 zusammenfasst", () => {
    const art = (euerZeile: EuerLineKey) => planKostenartForm43({ zeile: form43Zeile(kontenrahmen, euerZeile), euerZeile, kontenrahmen });
    expect(["schuldzinsen", "kursverluste", "kursgewinne", "privateKfz"].map((z) => art(z as EuerLineKey))).toEqual([
      "zinsaufwand",
      "neutralAufwand",
      "neutralErtrag",
      "sonstigeErloese",
    ]);
  });

  it("nicht abziehbare Teile bleiben bei ihrer Ausgabe, die Gewerbesteuer bei den Ertragsteuern", () => {
    const anteile = form43Anteile({
      ...{ datum: "2026-03-01", kontenrahmen, zeilen: {}, quelle: {} as BwaQuelle },
      ...{ bewirtungNichtAbziehbar: 3_000, geschenkeNichtAbziehbar: 5_000, gewerbesteuerNichtAbziehbar: 70_000 },
    });
    expect(anteile.map((a) => [planKostenartForm43(a), form43KostenartZeile(planKostenartForm43(a)!) === a.zeile, a.betrag])).toEqual([
      ["werbeReise", true, 3_000],
      ["werbeReise", true, 5_000],
      ["ertragsteuern", true, 70_000],
    ]);
  });
});

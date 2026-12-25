import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SzenarioHinweis, szenarioKunde, szenarioTage } from "./LiquiditaetSzenario.tsx";

/* Szenario der Liquiditätsvorschau (#2539): Tage aus dem Feld, Name der Wahl und der Satz über der Kurve */

describe("Szenario der Liquiditätsvorschau", () => {
  it.each([
    ["1", 1],
    [" 45 ", 45],
    ["365", 365],
    ["366", null],
    ["0", null],
    ["", null],
    ["-5", null],
    ["14,5", null],
    ["1e2", null],
  ])("Tage später „%s“ → %s", (text, tage) => {
    expect(szenarioTage(text)).toBe(tage);
  });

  it("nennt Kunden, alle und einen Kunden aus einem Link, der hier keine Eingänge hat", () => {
    const kunden = [{ id: "a", name: "Nordwerk" }];
    expect(szenarioKunde(kunden, "a")).toBe("Nordwerk");
    expect(szenarioKunde(kunden, "alle")).toBe("Alle Kunden");
    expect(szenarioKunde(kunden, "b")).toBe("Kunde ohne Eingänge");
  });

  const satz = (tage: number, anzahl: number, betrag: number) =>
    renderToStaticMarkup(createElement(SzenarioHinweis, { name: "Nordwerk", tage, bis: "2027-02-18", nachDemEnde: { anzahl, betrag } })).replace(
      /<[^>]+>/g,
      "",
    );

  it("sagt, welche Eingänge erst nach dem Ende kommen", () => {
    expect(satz(1, 0, 0)).toBe("Szenario: Nordwerk, Zahlung 1 Tag später.");
    expect(satz(30, 1, 119_000)).toBe(
      "Szenario: Nordwerk, Zahlung 30 Tage später. Ein Eingang über 1.190,00\u00a0€ kommt dadurch erst nach dem 18.02.2027 und fehlt im Stand am Ende.",
    );
    expect(satz(30, 2, 200_000)).toContain("2 Eingänge über 2.000,00\u00a0€ kommen dadurch erst nach dem 18.02.2027 und fehlen im Stand am Ende.");
  });
});

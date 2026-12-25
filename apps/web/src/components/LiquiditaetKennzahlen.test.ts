import { liquiditaetsVorschau, type LiquiditaetsPosten } from "@haben/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LiquiditaetKennzahlen, MindestbestandHinweis } from "./LiquiditaetKennzahlen.tsx";

/* Kennzahlen und Mindestbestand der Liquiditätsvorschau, ohne und mit Szenario (#2539) */

const posten = (datum: string, richtung: "ein" | "aus", betrag: number): LiquiditaetsPosten => ({
  datum,
  richtung,
  betrag,
  text: "Posten",
  quelle: { art: "rechnung", id: "r1" },
  sicherheit: "erwartet",
});
const vorschau = (eingang: string) =>
  liquiditaetsVorschau({
    heute: "2026-11-20",
    horizont: "13w",
    start: 1000_00,
    posten: [posten(eingang, "ein", 3000_00), posten("2026-12-10", "aus", 1500_00)],
  });
const basis = vorschau("2026-12-01");
const szenario = vorschau("2027-01-04");
const text = (element: Parameters<typeof renderToStaticMarkup>[0]) =>
  renderToStaticMarkup(element)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const konten = { konten: [], bestandIds: [], bestand: 1000_00, ruecklage: 0, bekannt: true };

describe("Liquiditätsvorschau: Kennzahlen", () => {
  it("zeigt Tiefpunkt und Ende im Szenario neben denen ohne", () => {
    const mit = text(createElement(LiquiditaetKennzahlen, { vorschau: basis, szenario, konten }));
    expect(mit).toContain("Tiefpunkt 1.000,00 € am 20.11.2026 Im Szenario -500,00 € am 10.12.2026");
    expect(mit).toContain("Am Ende 2.500,00 € am 18.02.2027 Im Szenario 2.500,00 € am 18.02.2027");
    expect(text(createElement(LiquiditaetKennzahlen, { vorschau: basis, szenario: null, konten }))).not.toContain("Im Szenario");
  });

  it("warnt vor dem Mindestbestand für beide getrennt", () => {
    const hinweis = (mindestbestand: number, mit: typeof szenario | null) =>
      text(createElement(MindestbestandHinweis, { vorschau: basis, szenario: mit, mindestbestand }));
    expect(hinweis(0, null)).toBe("");
    expect(hinweis(0, szenario)).toMatch(/^Im Szenario: Kontostand unterschreitet Mindestbestand am 10\.12\.2026\./);
    expect(hinweis(2000_00, szenario)).toMatch(/^Kontostand unterschreitet Mindestbestand am 20\.11\.2026\..* Im Szenario: Kontostand unterschreitet/);
  });
});

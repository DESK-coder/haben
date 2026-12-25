import { DEFAULT_OPTIONS, dunningAmounts, type LetterheadOptions } from "@haben/core";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildDunningPdf } from "./dunning.ts";
import { renderInvoicePdf } from "./pdf.ts";
import { sampleBuyer, sampleDocument, sampleSeller } from "./samples.ts";
import type { Letterhead } from "./types.ts";

/**
 * Umbruch langer Wörter im Fuß (#2101): Ein Wort, das nicht in die Spalte passt, bricht nach @, Punkt, / und - um und nur
 * innerhalb eines Teils, der allein nicht passt, nach jedem Zeichen. In der Randspalte von Elegant und Atelier bleibt es beim
 * Verkleinern (#454). Gemessen an der Lage der Wörter im gesetzten PDF (pdftotext -bbox).
 */
type Wort = { text: string; xMin: number; xMax: number; yMin: number; yMax: number };

function worte(pdf: Uint8Array): Wort[] | null {
  const dir = mkdtempSync(join(tmpdir(), "haben-fuss-umbruch-"));
  try {
    writeFileSync(join(dir, "beleg.pdf"), pdf);
    const xml = execFileSync("pdftotext", ["-bbox", "-l", "1", join(dir, "beleg.pdf"), "-"], { encoding: "utf8" });
    return [...xml.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g)].map((m) => ({
      xMin: Number(m[1]),
      yMin: Number(m[2]),
      xMax: Number(m[3]),
      yMax: Number(m[4]),
      // Die Umbruchstellen (U+200B) sind für das Lesen der Zeilen nicht von Belang
      text: m[5]!.replaceAll("​", ""),
    }));
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hatPdftotext = worte(renderInvoicePdf(sampleDocument())) !== null;

// Die Randspalte von Elegant und Atelier: 42 mm ab 158 mm (layout-elegant-rechts.typ, layout-atelier-rechts.typ)
const MM = (mm: number) => (mm / 25.4) * 72;

const EMAIL = "buchhaltung@mustermannconsulting.de";
const URL = "https://www.mustermann-consulting.de/kontakt/rechnungen";
const LANG = "A".repeat(60);
// Zwei volle Spalten: Erst wenn der Platz knapp ist, bricht ein Wort um, sonst bekäme seine Spalte die Breite (#1649)
const VOLL = "B".repeat(60);

const optionen = (footerColumns: string[]): LetterheadOptions => ({ ...DEFAULT_OPTIONS, footerColumns, footerCustom: true });

const rechnung = (layout: Letterhead["layout"], options: LetterheadOptions, email = EMAIL) =>
  renderInvoicePdf({ ...sampleDocument(), seller: { ...sampleSeller, email }, ...(layout ? { layout } : {}), options });

const mahnung = (layout: Letterhead["layout"], options: LetterheadOptions, email = EMAIL) =>
  buildDunningPdf({
    level: 2,
    date: "2026-10-16",
    dueDate: "2026-10-26",
    seller: { ...sampleSeller, email },
    buyer: sampleBuyer,
    invoice: { number: "2026-034", issueDate: "2026-09-02", dueDate: "2026-09-16" },
    amounts: dunningAmounts({ open: 1_740_958, dueDate: "2026-09-16", date: "2026-10-16", fee: 5_000, flatFee: true, interestRate: 1_027 }),
    intro: "leider haben wir keinen Zahlungseingang erhalten.",
    closing: "Sollten Sie bereits gezahlt haben, ist dieses Schreiben gegenstandslos.",
    ...(layout ? { layout } : {}),
    options,
  });

const BELEGE = [
  ["Rechnung", rechnung],
  ["Mahnung", mahnung],
] as const;

// Der Fuß steht unten, bei Elegant und Atelier mit „Fuß: Unten“; Klar Klassisch ist die Vorlage ohne Layout
const FUSS_UNTEN: [string, Letterhead["layout"]][] = [
  ["Klar Klassisch", undefined],
  ["Klar Standard", { id: "klar" }],
  ["Elegant unten", { id: "elegant", optionen: { fuss: "unten" } }],
  ["Atelier unten", { id: "atelier", optionen: { fuss: "unten" } }],
];

/** Die Zeilen eines Fußes, von oben nach unten, mit der Lage der Wörter; nur unterhalb von `ab` (Oberkante des Fußes) */
function zeilen(alle: Wort[], ab: number): Wort[][] {
  const fuss = alle.filter((wort) => wort.yMin >= ab).sort((a, b) => a.yMin - b.yMin || a.xMin - b.xMin);
  const reihen: Wort[][] = [];
  for (const wort of fuss) {
    const reihe = reihen.at(-1);
    if (reihe && Math.abs(reihe[0]!.yMin - wort.yMin) < 1) reihe.push(wort);
    else reihen.push([wort]);
  }
  return reihen;
}

describe.skipIf(!hatPdftotext)("Fußzeile: lange Wörter an sinnvollen Stellen umbrechen (#2101)", () => {
  describe.each(BELEGE)("%s", (_art, setzen) => {
    describe.each(FUSS_UNTEN)("%s", (_name, layout) => {
      it("bricht eine E-Mail-Adresse nach @ und Punkt um, nicht mitten in einem Teil", () => {
        const alle = worte(setzen(layout, optionen(["{email}", "Sprechzeiten", VOLL, `${VOLL}\n{steuernummer}`])))!;
        const nachbar = alle.filter((wort) => wort.text === "Sprechzeiten").at(-1)!;
        const reihen = zeilen(alle, nachbar.yMin - 1).map((reihe) => reihe.filter((wort) => wort.xMax <= nachbar.xMin).map((wort) => wort.text));
        // Spalte 1 steht links von „Sprechzeiten“: erst „buchhaltung@“, darunter „mustermannconsulting.de“
        expect(reihen.map((reihe) => reihe.join(" ")).filter((text) => /buchhaltung|mustermann/.test(text))).toEqual([
          "buchhaltung@",
          "mustermannconsulting.de",
        ]);
        // Nichts läuft in die Nachbarspalte
        for (const wort of alle.filter((w) => /buchhaltung|mustermann/.test(w.text))) expect(wort.xMax).toBeLessThanOrEqual(nachbar.xMin);
      });

      it("bricht eine URL nur nach / oder Punkt um und eine IBAN nur an ihren Leerzeichen", () => {
        const alle = worte(setzen(layout, optionen([`Web: ${URL}`, "NACHBAR\n{iban}", VOLL, `${VOLL}\n{steuernummer}`])))!;
        const nachbar = alle.filter((wort) => wort.text === "NACHBAR").at(-1)!;
        const iban = alle.filter((wort) => /^(DE\d\d|\d{4}|\d\d)$/.test(wort.text) && wort.yMin >= nachbar.yMin - 1);
        // Die IBAN steht in Vierergruppen, in keiner Gruppe eine Umbruchstelle: Typst bricht am Leerzeichen
        expect(iban.map((wort) => wort.text).join(" ")).toBe("DE89 3704 0044 0532 0130 00");
        const reihen = zeilen(alle, nachbar.yMin - 1)
          .map((reihe) =>
            reihe.filter((wort) => wort.xMax <= nachbar.xMin && /https|mustermann|kontakt|rechnungen|www|\/|\./.test(wort.text)).map((wort) => wort.text),
          )
          .filter((reihe) => reihe.length > 0)
          .map((reihe) => reihe.join(""));
        expect(reihen.length).toBeGreaterThan(1);
        // Jede Zeile außer der letzten endet auf einen Trenner; zusammen ergeben sie die URL
        for (const reihe of reihen.slice(0, -1)) expect(reihe).toMatch(/[/.-]$/);
        expect(reihen.join("")).toBe(URL);
      });

      it("bricht einen Teil, der allein nicht in die Spalte passt, weiter innerhalb der Spalte", () => {
        const alle = worte(setzen(layout, optionen([LANG, "NACHBAR", "Termine", "{steuernummer}"])))!;
        const nachbar = alle.filter((wort) => wort.text === "NACHBAR").at(-1)!;
        const teile = alle.filter((wort) => /^A+$/.test(wort.text) && wort.yMin >= nachbar.yMin - 1);
        expect(teile.length).toBeGreaterThan(1);
        expect(teile.map((wort) => wort.text).join("")).toBe(LANG);
        for (const wort of teile) expect(wort.xMax).toBeLessThanOrEqual(nachbar.xMin);
      });

      it("ein Wort, das in die Spalte passt, bleibt in einer Zeile", () => {
        const alle = worte(setzen(layout, optionen(["{email}", "Sprechzeiten", "Termine", "{steuernummer}"])))!;
        const wort = alle.filter((w) => w.text === "Sprechzeiten");
        expect(wort).toHaveLength(1);
        expect(wort[0]!.xMax - wort[0]!.xMin).toBeGreaterThan(20);
      });
    });
  });

  // Die Breiten gelten für die Schrift von Klar Klassisch (IBM Plex Sans): „NACHBAR“ hat die Mindestbreite von 25 mm, die drei
  // anderen Spalten teilen sich den Rest (115,3 pt)
  describe.each(BELEGE)("%s: Messung in den tatsächlichen Schnitten", (_art, setzen) => {
    const vier = (spalte: string) => optionen([spalte, "NACHBAR", VOLL, `${VOLL}\n{steuernummer}`]);

    it("ein Wort, das nur fett zu breit ist, bricht um und läuft nicht in die Nachbarspalte", () => {
      // „buchhaltung@mustermannconso.de“: normal 113,7 pt, fett 117,4 pt
      const alle = worte(setzen(undefined, vier("*{email}*"), "buchhaltung@mustermannconso.de"))!;
      const nachbar = alle.filter((wort) => wort.text === "NACHBAR").at(-1)!;
      const adresse = alle.filter((wort) => /buchhaltung|mustermannco|^de$/.test(wort.text));
      expect(adresse.length).toBeGreaterThan(1);
      for (const wort of adresse) expect(wort.xMax).toBeLessThanOrEqual(nachbar.xMin);
    });

    it("ein Teil in Normalschrift hinter einem fetten Teil wird in seinem eigenen Schnitt gemessen", () => {
      // Der Teil „buchhaltungmustermannconsult“ passt allein (102 pt), mit dem fetten Vorsatz davor wäre er zu breit
      const teil = "buchhaltungmustermannconsult";
      const alle = worte(setzen(undefined, vier("*xxxxxxxxxxxxxxxxxxxx.*{email}"), teil))!;
      expect(alle.find((wort) => wort.text === teil)).toBeDefined();
    });
  });

  describe.each([
    ["Elegant", { id: "elegant", optionen: { fuss: "rechts" } }],
    ["Atelier", { id: "atelier", optionen: { fuss: "rechts" } }],
  ] as const)("%s mit Fuß in der Randspalte", (_name, layout) => {
    it.each(BELEGE)("%s: eine zu breite E-Mail-Adresse steht ungetrennt in einer Zeile, etwas kleiner gesetzt", (_art, setzen) => {
      const alle = worte(setzen(layout, optionen(["{email}", "Sprechzeiten"])))!;
      const adresse = alle.filter((wort) => wort.text === EMAIL);
      expect(adresse).toHaveLength(1);
      const nachbar = alle.filter((wort) => wort.text === "Sprechzeiten").at(-1)!;
      // Kleiner als die Nachbarzeile (einpassen, #454), nicht umbrochen und nicht über den rechten Rand hinaus
      expect(adresse[0]!.yMax - adresse[0]!.yMin).toBeLessThan(nachbar.yMax - nachbar.yMin);
      expect(adresse[0]!.xMin).toBeGreaterThanOrEqual(MM(158) - 1);
      expect(adresse[0]!.xMax).toBeLessThanOrEqual(MM(158 + 42) + 1);
    });
  });
});

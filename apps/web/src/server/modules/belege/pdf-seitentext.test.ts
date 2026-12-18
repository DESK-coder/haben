import { PdfError } from "@speicherstadt/pdf";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TEXT_CHARS, pdfPageTexts, textForModel } from "./pdf-seitentext.ts";
import { pdfDienst, schliesseBelegseiten } from "./pdf-dienst.ts";
import { scanPdf, textPdf } from "./test-text-pdf.ts";

vi.mock("../../env.ts", () => ({ env: () => ({}) }));
afterAll(schliesseBelegseiten);
afterEach(() => {
  vi.restoreAllMocks();
});

const RECHNUNG = "Netzwerk Hosting GmbH\nRechnung RE-2026/0815 vom 15.09.2026\nWebhosting Business 12 Monate 154,32 EUR\nUmsatzsteuer 19 % 29,32 EUR";

describe("Text der Seiten für das Modell (#329)", () => {
  it("nimmt nur Seiten mit brauchbarem Text; ein Stempel oder Wasserzeichen reicht nicht", () => {
    const result = textForModel([RECHNUNG, "KOPIE", "   \n  ", "Seite 4: Allgemeine Geschäftsbedingungen der Netzwerk Hosting GmbH, Stand 2026"]);
    expect(result.missingPages).toEqual([2, 3]);
    expect(result.cut).toBe(false);
    expect(result.text).toContain("--- Seite 1 ---\nNetzwerk Hosting GmbH");
    expect(result.text).toContain("--- Seite 4 ---");
    expect(result.text).not.toContain("KOPIE");
  });

  it("ohne brauchbaren Text: kein Text", () => {
    expect(textForModel(["", "  "])).toEqual({ text: null, missingPages: [1, 2], cut: false });
  });

  it("kürzt sehr langen Text und sagt es", () => {
    const result = textForModel([`${RECHNUNG}\n${"Position 1 Hosting 10,00 EUR\n".repeat(5000)}`]);
    expect(result.cut).toBe(true);
    expect(result.text!.length).toBeLessThanOrEqual(MAX_TEXT_CHARS + 50);
  });

  it("liest die Textschicht je Seite, in der Reihenfolge der Seiten, und erkennt mehr Seiten als erlaubt", async () => {
    const pdf = textPdf([RECHNUNG, "", "Seite drei mit Zahlungsbedingungen: zahlbar binnen 14 Tagen ohne Abzug"]);
    const info = vi.spyOn(pdfDienst().leser, "info");
    const two = await pdfPageTexts(pdf, 2);
    expect(two?.truncated).toBe(true);
    expect(info).not.toHaveBeenCalled();
    expect(two?.pages).toHaveLength(2);
    expect(two?.pages[0]).toContain("Rechnung RE-2026/0815");
    expect(two?.pages[1]?.trim()).toBe("");
    const all = await pdfPageTexts(pdf, 3);
    expect(all?.truncated).toBe(false);
    expect(all?.pages[2]).toContain("Zahlungsbedingungen");
    const modell = textForModel(all!.pages);
    expect(modell.missingPages).toEqual([2]);
    expect(modell.text).toContain("--- Seite 3 ---");
  });

  it.each([0, 90, 180, 270])("ordnet bei %i° die separat gespeicherte Betragsspalte den richtigen Positionen zu", async (winkel) => {
    const pdf = textPdf([["Webhosting Business\nDomain im Dezember", "154,32 EUR\n12,00 EUR"]], 595, winkel);
    const gelesen = await pdfPageTexts(pdf, 1);
    expect(gelesen?.pages[0]?.split("\n").map((zeile) => zeile.replace(/ +/g, " "))).toEqual([
      "Webhosting Business 154,32 EUR",
      "Domain im Dezember 12,00 EUR",
    ]);
  });

  it("behält reine Scans als leere Seite", async () => {
    const gelesen = await pdfPageTexts(scanPdf(), 1);
    expect(gelesen?.pages).toEqual([""]);
    expect(textForModel(gelesen!.pages)).toEqual({ text: null, missingPages: [1], cut: false });
  });

  it("unterscheidet die Wortgrenze des Lesers von der Seitenzahl", async () => {
    const { leser } = pdfDienst();
    vi.spyOn(leser, "pageText").mockResolvedValueOnce({ width: 595, height: 842, lines: [], truncated: true });
    const gelesen = await pdfPageTexts(textPdf([RECHNUNG]), 1);
    expect(gelesen).toMatchObject({ cut: true, truncated: false });
  });

  it("liest für die Tokenschätzung auch Seiten jenseits der Vorschaugrenze", async () => {
    const pdf = textPdf(Array.from({ length: 51 }, (_, i) => `Seite ${i + 1}`));
    const gelesen = await pdfPageTexts(pdf, 100);
    expect(gelesen?.pages[50]).toBe("Seite 51");
    expect(gelesen?.truncated).toBe(false);
  });

  it("meldet einen ausgelasteten Leser, statt den Beleg wie einen Scan ohne Text zu behandeln", async () => {
    vi.spyOn(pdfDienst().leser, "pageCount").mockRejectedValueOnce(new PdfError("busy"));
    await expect(pdfPageTexts(textPdf([RECHNUNG]), 2)).rejects.toMatchObject({ reason: "pdf-ausgelastet" });
  });

  it("begrenzt den Text aller Seiten zusammen auf 20 MiB", async () => {
    const achtMiB = "Ü".repeat(4 * 1024 * 1024);
    vi.spyOn(pdfDienst().leser, "pageText").mockResolvedValue({
      width: 595,
      height: 842,
      lines: [{ rotation: 0, words: [{ text: achtMiB, x: 50, y: 60, width: 200, height: 12 }] }],
      truncated: false,
    });
    expect((await pdfPageTexts(textPdf(["A", "B"]), 5))?.pages).toHaveLength(2);
    expect(await pdfPageTexts(textPdf(["A", "B", "C"]), 5)).toBeNull();
  });

  it("bei kaputter Datei: null statt Fehler", async () => {
    expect(await pdfPageTexts(new TextEncoder().encode("%PDF-1.4 kaputt"), 2)).toBeNull();
  });
});

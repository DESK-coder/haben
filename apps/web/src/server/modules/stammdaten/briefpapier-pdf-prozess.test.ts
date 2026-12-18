import { describe, expect, it } from "vitest";
import { BRIEFPAPIER_PDF_MAX_MEMORY_BYTES, BRIEFPAPIER_PDF_TIMEOUT_MS, pruefeBriefpapierPdfBegrenzt } from "./briefpapier-pdf-prozess.ts";

describe("PDF-Prüfung im begrenzten Prozess", () => {
  it("verwendet die Limits des bestehenden PDF-Lesers", () => {
    expect(BRIEFPAPIER_PDF_TIMEOUT_MS).toBe(15_000);
    expect(BRIEFPAPIER_PDF_MAX_MEMORY_BYTES).toBe(512 * 1024 * 1024);
  });

  it("prüft eine beschädigte Datei im Worker und gibt keinen Prozessfehler nach außen", async () => {
    const result = await pruefeBriefpapierPdfBegrenzt(new TextEncoder().encode("%PDF-1.7 kaputt"));
    expect(result.geeignet).toBe(false);
    expect(result.gruende[0]).toMatch(/PDF-Prüfung wurde abgebrochen/);
  });
});

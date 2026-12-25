import { spawnSync } from "node:child_process";
import { dunningAmounts, EINGEBAUTE_LAYOUTS } from "@haben/core";
import { parseEInvoiceXml } from "@speicherstadt/einvoice/read";
import { describe, expect, it } from "vitest";
import { invoiceFilename } from "./dateiname.ts";
import { buildDunningPdf, dunningPdfData } from "./dunning.ts";
import { invoiceKindTitle, texts } from "./i18n.ts";
import { pdfData, renderInvoicePdf } from "./pdf.ts";
import { sampleBuyer, sampleDocument, sampleSeller } from "./samples.ts";
import { dunningSheetText } from "./sheet-text.ts";
import { buildEInvoice } from "./xml.ts";

/* #3744: Eine Gutschrift, die der Kunde im Gutschriftverfahren ausgestellt hat, heißt in den Dokumenten dazu „Gutschrift“ */
const hasPoppler = spawnSync("pdftotext", ["-v"]).status === 0;
const textOf = (pdf: Uint8Array) => spawnSync("pdftotext", ["-raw", "-", "-"], { input: pdf, encoding: "utf8" }).stdout.replace(/\s+/g, " ");

describe("Titel und Dateiname einer erhaltenen Gutschrift", () => {
  const gutschrift = { kind: "rechnung", variant: null, documentType: "gutschrift" } as const;

  it("heißt Gutschrift, auf Englisch Self-billed invoice; ohne Belegart entscheidet weiter die Art", () => {
    expect(invoiceKindTitle(texts("de"), gutschrift)).toBe("Gutschrift");
    expect(invoiceKindTitle(texts("en"), gutschrift)).toBe("Self-billed invoice");
    expect(invoiceKindTitle(texts("de"), { ...gutschrift, documentType: null })).toBe("Rechnung");
    expect(invoiceKindTitle(texts("de"), { kind: "rechnung", variant: "abschlag" })).toBe("Abschlagsrechnung");
    expect(invoiceKindTitle(texts("de"), { kind: "storno" })).toBe("Stornorechnung");
  });

  it("gibt dem Anhang der E-Mail den Namen Gutschrift", () => {
    const facts = { number: "GS-2026-12", language: "de", format: "zugferd", seller: sampleSeller } as const;
    expect(invoiceFilename({ ...facts, ...gutschrift }, "pdf")).toMatch(/^Gutschrift-GS-2026-12-.*\.pdf$/);
    expect(invoiceFilename({ ...facts, kind: "rechnung" }, "pdf")).toMatch(/^Rechnung-GS-2026-12-.*\.pdf$/);
  });
});

describe("Mahnung zu einer erhaltenen Gutschrift", () => {
  const doc = (documentType?: "gutschrift") => ({
    level: 2 as const,
    date: "2026-10-16",
    dueDate: "2026-10-26",
    seller: sampleSeller,
    buyer: sampleBuyer,
    invoice: { number: "GS-2026-12", issueDate: "2026-09-02", dueDate: "2026-09-16", documentType },
    amounts: dunningAmounts({ open: 11_900, dueDate: "2026-09-16", date: "2026-10-16", fee: 0, flatFee: false, interestRate: null }),
    intro: "Guten Tag,",
    closing: "Mit freundlichen Grüßen",
  });

  it("nennt Bezug, Nummer, Betrag und Verwendungszweck nach der Gutschrift", () => {
    const data = dunningPdfData(doc("gutschrift"));
    expect(data.reference).toBe("zur Gutschrift GS-2026-12 vom 02.09.2026");
    expect(data.docTitle).toContain("zur Gutschrift GS-2026-12");
    expect(data.meta).toContainEqual({ label: "Nummer der Gutschrift", value: "GS-2026-12" });
    expect(data.rows[0]!.label).toBe("Offener Gutschriftbetrag");
    expect(data.payment).toContain("unter Angabe der Gutschrift GS-2026-12");
    expect(data.paymentDetails!.reference).toBe("Gutschrift GS-2026-12");
    expect(data.invoiceLabels).toEqual({ number: "Gutschrift", date: "Gutschriftdatum" });
    expect(
      dunningSheetText(data)
        .flatMap((teil) => teil.lines)
        .join("\n"),
    ).not.toMatch(/Rechnung/);
  });

  it("bleibt zu einer Rechnung wie bisher", () => {
    const data = dunningPdfData(doc());
    expect(data.reference).toBe("zur Rechnung GS-2026-12 vom 02.09.2026");
    expect(data.meta).toContainEqual({ label: "Rechnungsnummer", value: "GS-2026-12" });
    expect(data.rows[0]!.label).toBe("Offener Rechnungsbetrag");
    expect(data.payment).toContain("unter Angabe der Rechnungsnummer GS-2026-12");
    expect(data.paymentDetails!.reference).toBe("Rechnung GS-2026-12");
  });

  // Der Tabellenkopf steht in den Vorlagen, nicht in den Daten: das bisherige Layout und jedes eingebaute zeigen beide Fälle
  for (const layout of [undefined, ...EINGEBAUTE_LAYOUTS.map(({ id }) => ({ id }))]) {
    it.skipIf(!hasPoppler)(`druckt den Tabellenkopf im Layout ${layout?.id ?? "Klassisch"} nach der Belegart`, () => {
      const mit = textOf(buildDunningPdf({ ...doc("gutschrift"), layout }));
      expect(mit).toMatch(/Gutschrift Gutschriftdatum Fällig seit Offen/i);
      expect(mit).not.toMatch(/Rechnung/);
      expect(textOf(buildDunningPdf({ ...doc(), layout }))).toMatch(/Rechnung Rechnungsdatum Fällig seit Offen/i);
    });
  }
});

describe("Storno und Korrektur zu einer erhaltenen Gutschrift", () => {
  const corrects = { number: "GS-2026-12", issueDate: "2026-09-02" };

  for (const { kind, titel, satz, original } of [
    {
      kind: "storno",
      titel: "Stornorechnung",
      satz: "Die ursprüngliche Gutschrift wird storniert.",
      original: "The original self-billed invoice is cancelled.",
    },
    {
      kind: "korrektur",
      titel: "Rechnungskorrektur",
      satz: "Die ursprüngliche Gutschrift wird um den ausgewiesenen Betrag korrigiert.",
      original: "The original self-billed invoice is adjusted by the amount shown.",
    },
  ] as const) {
    it(`${titel} nennt die Gutschrift im Bezug und im Zahlungssatz, der eigene Titel bleibt`, () => {
      const doc = { ...sampleDocument({ kind }), corrects: { ...corrects, documentType: "gutschrift" as const } };
      expect(pdfData(doc)).toMatchObject({ title: titel, reference: "zur Gutschrift GS-2026-12 vom 02.09.2026", payment: satz });
      expect(pdfData({ ...doc, language: "en" })).toMatchObject({
        reference: "relating to self-billed invoice GS-2026-12 of 2 Sept 2026",
        payment: original,
      });
    });

    it(`${titel} zu einer Rechnung bleibt wie bisher`, () => {
      const data = pdfData({ ...sampleDocument({ kind }), corrects });
      expect(data.reference).toBe("zur Rechnung GS-2026-12 vom 02.09.2026");
      expect(data.payment).toBe(satz.replace("Gutschrift", "Rechnung"));
    });
  }

  it("schreibt denselben Zahlungssatz ins XML der E-Rechnung", async () => {
    const { xml } = await buildEInvoice({ ...sampleDocument({ kind: "storno" }), corrects: { ...corrects, documentType: "gutschrift" } });
    expect(parseEInvoiceXml(xml).paymentTerms).toBe("Die ursprüngliche Gutschrift wird storniert.");
  });

  it.skipIf(!hasPoppler)("druckt den Bezug ins PDF", () => {
    const pdf = renderInvoicePdf({ ...sampleDocument({ kind: "storno" }), corrects: { ...corrects, documentType: "gutschrift" } });
    expect(textOf(pdf)).toContain("zur Gutschrift GS-2026-12 vom 02.09.2026");
  });
});

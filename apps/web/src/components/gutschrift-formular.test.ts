import type { TaxTreatment } from "@haben/core";
import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ForeignInvoiceCostCenters } from "./ForeignInvoiceCostCenters.tsx";
import { CustomerSection } from "./ForeignInvoiceParts.tsx";
import { TaxSection } from "./ForeignInvoiceTax.tsx";
import { nummerOf } from "./postfach-ausgang-helfer.ts";
import { PostfachAusgangTabelle } from "./PostfachAusgangTabelle.tsx";
import { treatmentHint } from "./treatment-hint.ts";
import { UmsatzgrenzeDialog } from "./UmsatzgrenzeDialog.tsx";

vi.mock("./EditContactDialog.tsx", () => ({ EditContactDialog: () => null }));
vi.mock("./ConfirmDialog.tsx", () => ({ ConfirmDialog: ({ title }: { title: string }) => title }));

/*
 * #3744: Ist der Haken „Der Kunde hat diese Rechnung ausgestellt (Gutschrift)“ gesetzt, spricht auch das übrige Formular
 * von der Gutschrift. Das ganze Formular prüft gutschrift-anzeige.spec.ts; hier die Teile, die von der Steuer abhängen.
 */
const BEHANDLUNGEN = [
  "regulaer",
  "kleinunternehmer",
  "reverse_charge",
  "bauleistung_13b",
  "ig_lieferung",
  "ausfuhr",
  "steuerfrei",
  "steuerfrei_vorsteuer",
] as const;

const steuer = (treatment: TaxTreatment, art: "rechnung" | "gutschrift", kleinunternehmer = false) =>
  renderToStaticMarkup(
    createElement(TaxSection, {
      art,
      treatment,
      onTreatment: () => {},
      kleinunternehmer,
      exemptionReason: "",
      onExemptionReason: () => {},
      foreignPlace: null,
      onForeignPlace: () => {},
      assetDisposal: false,
      onAssetDisposal: () => {},
      rows: [{ rate: treatment === "regulaer" ? "1900" : "0", net: "100,00", tax: "0,00" }],
      onRows: () => {},
    }),
  );
/** Text ohne die Auswahl der Behandlungen, deren Einträge auch im Editor so heißen */
const text = (html: string) => html.replace(/<select[\s\S]*?<\/select>/g, " ").replace(/<[^>]*>/g, " ");

describe("Upload-Formular einer Gutschrift (#3744)", () => {
  it.each(BEHANDLUNGEN)("Steuer, %s: spricht nirgends von der Rechnung", (treatment) => {
    for (const kleinunternehmer of [false, true]) expect(text(steuer(treatment, "gutschrift", kleinunternehmer))).not.toMatch(/Rechnung/);
  });

  it("Steuer, Rechnung: bleibt wie bisher", () => {
    expect(text(steuer("bauleistung_13b", "rechnung"))).toContain("die Rechnung zeigt keine Umsatzsteuer");
    expect(text(steuer("bauleistung_13b", "gutschrift"))).toContain("die Gutschrift zeigt keine Umsatzsteuer");
  });

  it("Hinweis zur Behandlung: Vorgabe Rechnung, wie im Editor", () => {
    expect(treatmentHint("ig_lieferung", false)).toContain("zur Rechnung aufbewahren");
    expect(treatmentHint("ig_lieferung", false, undefined, "gutschrift")).toContain("zur Gutschrift aufbewahren");
    expect(treatmentHint("kleinunternehmer", false, true, "gutschrift")).toContain("Die Gutschrift bleibt nach § 19 UStG");
    expect(treatmentHint("kleinunternehmer", false, true, "gutschrift")).toContain("nicht das Gutschriftdatum");
  });

  it("Hinweis unter dem Kunden und Rückfrage zur Umsatzgrenze nennen die Belegart", () => {
    const kunde = (art: "rechnung" | "gutschrift") =>
      text(
        renderToStaticMarkup(
          createElement(CustomerSection, {
            art,
            proposal: { buyerName: "Printshop Nord GmbH", contactId: null } as ComponentProps<typeof CustomerSection>["proposal"],
            customers: [],
            contactId: "",
            onContactId: () => {},
            onNewContact: () => {},
            onContactSaved: () => {},
          }),
        ),
      );
    expect(kunde("gutschrift")).toContain("Auf der Gutschrift: Printshop Nord GmbH.");
    expect(kunde("rechnung")).toContain("Auf der Rechnung: Printshop Nord GmbH.");
    const grenze = (art?: "gutschrift") =>
      renderToStaticMarkup(
        createElement(UmsatzgrenzeDialog, {
          warnung: { umsatz: 9_900_000, rechnung: 200_000, grenze: 10_000_000 },
          action: "übernehmen",
          onClose: () => {},
          onConfirm: () => {},
          ...(art ? { art } : {}),
        }),
      );
    expect(grenze("gutschrift")).toContain("Gutschrift trotz möglicher Überschreitung der Umsatzgrenze übernehmen?");
    expect(grenze()).toContain("Rechnung trotz möglicher Überschreitung der Umsatzgrenze übernehmen?");
  });

  it("Kostenstellen gelten für die ganze Gutschrift", () => {
    const pv = { id: "a", dimension: "kost1" as const, code: "PV_1", name: "Photovoltaik", archivedAt: null };
    const html = (art: "rechnung" | "gutschrift") =>
      renderToStaticMarkup(createElement(ForeignInvoiceCostCenters, { art, kostenstellen: [pv], value: { kost1Id: null, kost2Id: null }, onChange: () => {} }));
    expect(html("gutschrift")).toContain("für die ganze Gutschrift");
    expect(html("rechnung")).toContain("für die ganze Rechnung");
  });
});

describe("„Zu übernehmen“ nennt eine wartende Gutschrift (#3744)", () => {
  const eintrag = { id: "a", filename: "GS-2026-12.pdf", herkunft: "api" as const, sender: "Webshop", subject: "", receivedAt: null, size: 1 };
  const tabelle = (documentType: "gutschrift" | null) =>
    renderToStaticMarkup(
      createElement(PostfachAusgangTabelle, {
        liste: [{ ...eintrag, documentType }],
        gewaehlt: new Set<string>(),
        busy: false,
        onAlle: () => {},
        onUmschalten: () => {},
        onUebernehmen: () => {},
        onAnsehen: () => {},
        onVerwerfen: () => {},
      }),
    );

  it("steht an der Zeile, sichtbar und im Namen des Knopfs; eine Rechnung bleibt wie bisher", () => {
    expect(tabelle("gutschrift").replace(/<[^>]*>/g, " ")).toContain("Gutschrift");
    expect(tabelle("gutschrift")).toContain('aria-label="Übernehmen Gutschrift GS-2026-12"');
    expect(tabelle(null)).not.toContain("Gutschrift");
    expect(tabelle(null)).toContain('aria-label="Übernehmen GS-2026-12"');
  });

  it("liest die Nummer auch aus „Gutschrift-GS-2026-12.pdf“", () => {
    expect(nummerOf("Gutschrift-GS-2026-12.pdf")).toBe("GS-2026-12");
    expect(nummerOf("Rechnung-DE-2026090026.pdf")).toBe("DE-2026090026");
    expect(nummerOf("gutschrift.pdf")).toBe("gutschrift.pdf");
  });
});

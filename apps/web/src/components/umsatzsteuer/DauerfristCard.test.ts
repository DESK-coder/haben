import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({ Link: () => null, useRouter: () => ({ invalidate: vi.fn() }) }));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("../../server/functions/elster-klaerung.ts", () => ({ klaereElsterUebermittlung: vi.fn() }));
vi.mock("../../server/functions/eric.ts", () => ({ getElsterAuftrag: vi.fn() }));
vi.mock("../../server/functions/vat.ts", () => ({ saveVatDauerfrist: vi.fn(), submitVatDauerfrist: vi.fn() }));
import { DauerfristCard } from "./DauerfristCard.tsx";

type Overview = ComponentProps<typeof DauerfristCard>["overview"];
type Vorschlag = NonNullable<Overview["vorschlag"]>;

const karte = (vorschlag: Vorschlag) =>
  renderToStaticMarkup(
    createElement(DauerfristCard, {
      overview: {
        year: 2026,
        frequency: "monatlich",
        termin: { zeitraum: { year: 2026, month: 1 }, datum: "2026-02-10" },
        active: false,
        own: null,
        sent: false,
        vorschlag,
        submissions: [],
        unklar: null,
      },
      setup: { certificate: null, herstellerIdConfigured: false, mode: "eric", companyIssues: [] },
    }),
  ).replaceAll("\u00a0", " ");

// #2789, Fall „spät gebucht“: Die Karte sagt, dass der Vorschlag unvollständig ist, und nennt die Zeiträume (Review #3879)
describe("Dauerfristverlängerung: Hinweis zum Vorschlag der Sondervorauszahlung (#2789)", () => {
  const spaetGebucht: Vorschlag = {
    betrag: 174_500,
    vorauszahlungen: 1_600_000,
    angerechnet: 0,
    months: 10,
    periods: 8,
    fehlend: [
      { year: 2025, month: 3 },
      { year: 2025, month: 4 },
    ],
  };

  it("fehlende Voranmeldungen: unvollständig, mit den Zeiträumen und den Monaten der Hochrechnung", () => {
    const html = karte(spaetGebucht);
    expect(html).toContain("Vorschlag 1.745,00 €");
    expect(html).toContain("hochgerechnet von 10 Monaten");
    expect(html).toContain("Unvollständig, ohne gesendete Voranmeldung: März und April 2025.");
  });

  it("keine Voranmeldung des Vorjahres da: kein Betrag als Vorschlag, nur die Zeiträume", () => {
    const fehlend = Array.from({ length: 12 }, (_, i) => ({ year: 2025, month: i + 1 }));
    const html = karte({ ...spaetGebucht, betrag: null, vorauszahlungen: 0, months: 12, periods: 0, fehlend });
    expect(html).toContain("Kein Vorschlag, ohne gesendete Voranmeldung: Januar bis Dezember 2025.");
    expect(html).not.toContain("Vorschlag 0,00 €");
  });

  it("ein Monat, eine Voranmeldung: in der Einzahl", () => {
    const html = karte({ ...spaetGebucht, months: 1, periods: 1, fehlend: [] });
    expect(html).toContain("hochgerechnet von einem Monat (aus einer gesendeten Voranmeldung).");
  });

  it("alle Voranmeldungen da und ganzjährig tätig: weder unvollständig noch hochgerechnet", () => {
    const html = karte({ ...spaetGebucht, months: 12, periods: 12, fehlend: [] });
    expect(html).toContain("aus 12 gesendeten Voranmeldungen");
    expect(html).not.toContain("Unvollständig");
    expect(html).not.toContain("hochgerechnet");
  });
});

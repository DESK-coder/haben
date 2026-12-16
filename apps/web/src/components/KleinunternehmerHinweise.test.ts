import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Ziel des Links sichtbar machen: Pfad, Bereich und Anker wie im Browser
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, search, hash, children }: { to: string; search?: { bereich?: string }; hash?: string; children: unknown }) =>
    createElement("a", { href: `${to}${search?.bereich ? `?bereich=${search.bereich}` : ""}${hash ? `#${hash}` : ""}` }, children as never),
}));

import { KleinunternehmerHinweise } from "./KleinunternehmerHinweise.tsx";

function vorjahr(netto: number, jahr = 2027) {
  return renderToStaticMarkup(
    createElement(KleinunternehmerHinweise, {
      stand: {
        jahr,
        gruendungsjahr: false,
        aktuell: { netto: 0, ungeklaert: false },
        vorjahr: { netto, ungeklaert: false },
        naheAktuell: false,
        vorjahresgrenzeUeberschritten: netto > 2_500_000,
        jahresgrenze: 10_000_000,
        vorjahresgrenze: 2_500_000,
      },
    }),
  );
}

/** Sichtbarer Text ohne Tags, geschützte Leerzeichen als Leerzeichen */
const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s/g, " ");

function hinweise(netto: number, ungeklaert = false) {
  return renderToStaticMarkup(
    createElement(KleinunternehmerHinweise, {
      stand: {
        jahr: 2026,
        gruendungsjahr: false,
        aktuell: { netto, ungeklaert },
        vorjahr: { netto: 0, ungeklaert: false },
        naheAktuell: false,
        vorjahresgrenzeUeberschritten: false,
        jahresgrenze: 10_000_000,
        vorjahresgrenze: 2_500_000,
      },
    }),
  );
}

describe("Kleinunternehmerhinweise für das Folgejahr (#717)", () => {
  it("warnt ab 20.000 Euro vereinnahmtem Umsatz vor der Grenze für das Folgejahr", () => {
    expect(hinweise(1_999_999)).toBe("");
    const html = hinweise(2_000_000);
    expect(html).toContain("im Jahr 2027");
    expect(html).toContain("25.000");
    expect(html).not.toContain("100.000");
    expect(html).not.toContain("bereits darüber");
  });

  it("weist bei 25.000,01 Euro auf die Überschreitung für das Folgejahr hin", () => {
    expect(hinweise(2_500_000)).not.toContain("bereits darüber");
    expect(hinweise(2_500_001)).toContain("bereits darüber");
  });

  it("zeigt ungeklärte Buchungen nur zusammen mit einer Grenzwarnung an", () => {
    expect(hinweise(1_999_999, true)).toBe("");
    expect(hinweise(2_000_000, true)).toContain("uneindeutige Importzahlungen");
  });
});

describe("Kleinunternehmerhinweis zur Vorjahresgrenze (#2844)", () => {
  it("nennt über 25.000 Euro im Vorjahr den Schritt und verlinkt die Steuern in den Firmendaten", () => {
    const html = vorjahr(2_500_001);
    expect(html).toContain('href="/einstellungen?bereich=firma#company-tax"');
    const hinweis = text(html);
    expect(hinweis).toContain(
      "Dann nimm in den Firmendaten den Haken „Kleinunternehmer nach § 19 UStG“ heraus und trage bei „Regelbesteuerung ab“ den 1. Januar 2027 ein.",
    );
    expect(hinweis).toContain(
      "Liegen Buchung und Gegenbuchung oder Rechnung und Storno samt Leistung ab dem 1. Januar 2027, sperren sie den Tag nicht. Gesendete Voranmeldungen sperren ihn weiterhin.",
    );
    // Das Jahr kommt aus dem Stand, nicht aus dem Text
    const spaeter = text(vorjahr(2_500_001, 2028));
    expect(spaeter).toContain("den 1. Januar 2028 ein.");
    expect(spaeter).toContain("samt Leistung ab dem 1. Januar 2028");
  });

  it("zeigt ohne überschrittene Vorjahresgrenze weder Hinweis noch Link (die Grenze rechnet kleinunternehmerStand)", () => {
    expect(vorjahr(2_500_000)).toBe("");
  });

  it("verlinkt die Firmendaten nicht, wenn nur das laufende Jahr nahe an der Grenze liegt", () => {
    expect(hinweise(2_500_001)).not.toContain("<a ");
  });
});

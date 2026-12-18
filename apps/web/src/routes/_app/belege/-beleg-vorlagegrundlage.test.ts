import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { VORLAGE_HINWEIS } from "../../../lib/belegliste.ts";
import { ablegenGrundText, AbschlagLautSchreiben, abschlagKlammer, OhnePositionen, VorlageHinweise } from "./-beleg-vorlagegrundlage.tsx";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params }: { children: unknown; params?: { id?: string } }) => createElement("a", { "data-dauerbeleg": params?.id }, children as never),
}));

const zwolfAbschlaege = Array.from({ length: 12 }, (_, i) => ({ beschreibung: `Abschlag ${i + 1}`, satz: 1900, netto: 10168 }));

type HinweisDaten = Parameters<typeof VorlageHinweise>[0]["data"];

/** Ausschnitt der Belegseite, den die Hinweise lesen: Zustand, Vorlagen und die beiden gespeicherten Spalten */
function hinweisDaten(zustand: HinweisDaten["zustand"], recurringDocumentId: string | null, vorlagen: { id: string; name: string }[]): HinweisDaten {
  return {
    zustand,
    vorlagen,
    document: { recurringDocumentId, abgelegtGrund: "kein_buchungsbeleg", abgelegtAm: null },
  } as unknown as HinweisDaten;
}

const hinweise = (data: HinweisDaten) =>
  renderToStaticMarkup(
    createElement(VorlageHinweise, {
      data,
      inhaber: true,
      busy: false,
      onRueckgaengig: () => {},
    }),
  );

describe("Belegseite einer Vorlagegrundlage (#3298)", () => {
  it("macht aus dem gespeicherten Grund den lesbaren Text", () => {
    expect(ablegenGrundText("kein_buchungsbeleg")).toBe("");
    expect(ablegenGrundText("kein_buchungsbeleg: Abschlagsplan")).toBe("Abschlagsplan");
    expect(ablegenGrundText(null)).toBe("");
  });

  it("zeigt Betrag, Laufzeit und gleiche Abschlagzeilen als Klammer", () => {
    const markup = renderToStaticMarkup(
      createElement(AbschlagLautSchreiben, {
        doc: { gross: 145200, serviceFrom: "2026-01-01", serviceTo: "2026-12-31" } as Parameters<typeof AbschlagLautSchreiben>[0]["doc"],
        zeilen: zwolfAbschlaege,
      }),
    );
    expect(markup).toContain("Abschlag laut Schreiben");
    expect(markup).toMatch(/1\.452,00\s€/);
    expect(markup).toMatch(/\(12 × 121,00\s€\)/);
    expect(markup).toContain("Laufzeit: 01.01.2026–31.12.2026");
    expect(markup).toContain("Keine Buchungspositionen");
  });

  it("zeigt beim Mietvertrag ohne Betrag kein „Abschlag laut Schreiben“", () => {
    const markup = renderToStaticMarkup(
      createElement(AbschlagLautSchreiben, {
        doc: { gross: 0, serviceFrom: null, serviceTo: null } as Parameters<typeof AbschlagLautSchreiben>[0]["doc"],
        zeilen: [],
      }),
    );
    expect(markup).not.toContain("Abschlag laut Schreiben");
    expect(markup).not.toMatch(/0,00\s€/);
    expect(markup).toContain("Vorlagegrundlage");
    expect(markup).toContain("Keine Buchungspositionen");
  });

  it("setzt keine Klammer bei einem einzelnen Abschlag (E.ON-Vertragsbestätigung)", () => {
    const markup = renderToStaticMarkup(
      createElement(AbschlagLautSchreiben, {
        doc: { gross: 7700, serviceFrom: null, serviceTo: null } as Parameters<typeof AbschlagLautSchreiben>[0]["doc"],
        zeilen: [{ beschreibung: "Abschlag Strom pro Monat", satz: 1900, netto: 6471 }],
      }),
    );
    expect(markup).toMatch(/77,00\s€/);
    expect(markup).not.toContain("×");
  });

  it("setzt keine Klammer, wenn die Zeilen verschieden sind oder nicht zum Betrag passen", () => {
    expect(abschlagKlammer({ gross: 145200 }, zwolfAbschlaege)).toMatch(/^\(12 × 121,00\s€\)$/);
    expect(abschlagKlammer({ gross: 145200 }, [...zwolfAbschlaege, { satz: 1900, netto: 5000 }])).toBeNull();
    expect(abschlagKlammer({ gross: 145201 }, zwolfAbschlaege)).toBeNull();
    expect(abschlagKlammer({ gross: 7700 }, [{ satz: 1900, netto: 6471 }])).toBeNull();
    expect(abschlagKlammer({ gross: 0 }, [])).toBeNull();
  });

  it("setzt die Klammer für zwölf gespeicherte Positionen ohne Beschreibung (#3386)", () => {
    // So kommen die Zeilen aus document_splits: Beschreibung leer, Netto und Satz je Rate; 12 × 119,00 € = 1.428,00 €
    const gespeichert = Array.from({ length: 12 }, () => ({ beschreibung: "", satz: 1900, netto: 10000 }));
    expect(abschlagKlammer({ gross: 142800 }, gespeichert)).toMatch(/^\(12 × 119,00\s€\)$/);
    expect(abschlagKlammer({ gross: 11900 }, gespeichert.slice(0, 1))).toBeNull();
  });

  it("zeigt beim Abgelegten den Abschlag-Kasten nicht, denn abgelegt wird jedes offene Original", () => {
    const doc = { gross: 145200, serviceFrom: "2026-01-01", serviceTo: "2026-12-31" } as Parameters<typeof AbschlagLautSchreiben>[0]["doc"];
    const zeilen = [{ beschreibung: "12 × 121,00 €", satz: 1900, netto: 12100 }];
    const abgelegt = renderToStaticMarkup(createElement(OhnePositionen, { zustand: "abgelegt", doc, zeilen }));
    expect(abgelegt).not.toContain("Abgelegt als kein Buchungsbeleg");
    expect(abgelegt).toContain("Keine Buchungspositionen: Der Beleg wird nicht gebucht.");
    expect(abgelegt).not.toContain("Abschlag laut Schreiben");
    expect(abgelegt).not.toContain("gebucht wird über den Dauerbeleg");
    expect(abgelegt).not.toContain("1.452,00");
    // Übernommen gilt weiter der Kasten laut Schreiben mit Verweis auf den Dauerbeleg
    const übernommen = renderToStaticMarkup(createElement(OhnePositionen, { zustand: "in_vorlage", doc, zeilen }));
    expect(übernommen).toContain("Abschlag laut Schreiben");
    expect(übernommen).toContain("Keine Buchungspositionen: Der Beleg wird nicht gebucht, gebucht wird über den Dauerbeleg.");
  });

  it("nennt „Abgelegt als kein Buchungsbeleg“ auf der Seite nur einmal", () => {
    const doc = { gross: 145200, serviceFrom: null, serviceTo: null, abgelegtGrund: "kein_buchungsbeleg", abgelegtAm: "2026-12-16T10:00:00Z" };
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(VorlageHinweise, {
          data: { zustand: "abgelegt", document: doc } as unknown as Parameters<typeof VorlageHinweise>[0]["data"],
          inhaber: true,
          busy: false,
          onRueckgaengig: () => {},
        }),
        createElement(OhnePositionen, { zustand: "abgelegt", doc: doc as unknown as Parameters<typeof OhnePositionen>[0]["doc"], zeilen: [] }),
      ),
    );
    expect(markup.match(/Abgelegt als kein Buchungsbeleg/g)?.length).toBe(1);
    expect(markup).toContain("Keine Buchungspositionen: Der Beleg wird nicht gebucht.");
  });

  it("zeigt den Vorlage-Verweis auch bei einer echten Rechnung und bei Abgelegt, ohne Vorlagegrundlagen-Hinweis", () => {
    const vorlagen = [{ id: "vorlage-1", name: "Wasservertrag" }];
    for (const zustand of ["neu", "gebucht"] as const) {
      const markup = hinweise(hinweisDaten(zustand, null, vorlagen));
      expect(markup).toContain("Vorlage:");
      expect(markup).toContain("Wasservertrag");
      expect(markup).toContain('data-dauerbeleg="vorlage-1"');
      expect(markup).not.toContain(VORLAGE_HINWEIS);
    }
    const abgelegt = hinweise(hinweisDaten("abgelegt", null, vorlagen));
    expect(abgelegt).toContain("Abgelegt als kein Buchungsbeleg");
    expect(abgelegt).toContain("Vorlage:");
    expect(abgelegt).not.toContain(VORLAGE_HINWEIS);
  });

  it("zeigt keinen Vorlage-Verweis am Dauerbeleg selbst oder ohne Vorlage", () => {
    expect(hinweise(hinweisDaten("neu", "vorlage-1", [{ id: "vorlage-1", name: "Wasservertrag" }]))).toBe("");
    expect(hinweise(hinweisDaten("gebucht", null, []))).toBe("");
  });

  it("nennt bei In Vorlage übernommen weiter den Vorlagegrundlagen-Hinweis", () => {
    const markup = hinweise(hinweisDaten("in_vorlage", null, [{ id: "vorlage-1", name: "Wasservertrag" }]));
    expect(markup).toContain("Vorlage:");
    expect(markup).toContain("Wasservertrag");
    expect(markup).toContain(VORLAGE_HINWEIS);
  });
});

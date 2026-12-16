import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { betragszeileAus } from "../lib/betragszeile.ts";
import { dauerbelegErrors } from "./DauerbelegForm.tsx";
import { DauerbelegTermine, type DauerbelegState } from "./DauerbelegTeile.tsx";

// Die Kontaktauswahl des Formulars zieht die Server Functions und damit die Umgebungsprüfung nach; hier wird nichts davon
// gebraucht, geprüft werden nur die Fehler je Feld
vi.mock("../server/functions/contacts.ts", () => ({ getContactDetail: vi.fn(), saveContact: vi.fn() }));
vi.mock("../server/functions/bankverbindungen.ts", () => ({ getBankverbindungAuswahl: vi.fn() }));

/*
 * Kategorie je Position (#355, #2875): Eine Fläche gibt es bei Miete und häuslichem Arbeitszimmer (`flaecheIssues` in
 * `packages/core`, wie am Beleg). Der Hinweis gehört an die sichtbare Position, nicht erst nach dem Speichern an die
 * ausgeblendete Entnahme, die das Formular gar nicht zeigt.
 */

const MIETE = "aaaaaaaa-1111-4111-8111-111111111111";
const ENTNAHME = "bbbbbbbb-2222-4222-8222-222222222222";
const HINWEIS =
  "Für Telefon gibt es keinen Privatanteil nach Fläche; möglich ist er nur bei Miete für Geschäftsräume und beim häuslichen Arbeitszimmer. Entferne die Zeile.";

const zustand: DauerbelegState = {
  name: "Büromiete Hafenstraße",
  supplierName: "Hafen Immobilien",
  supplierUstId: "",
  supplierContactId: null,
  reference: "",
  payment: "bank",
  note: "",
  recurrence: "P1M",
  nextDate: "2026-09-01",
  startDate: "",
  endDate: "",
  dueDays: "3",
};

/** Eine Position mit dem ganzen Betrag in `kategorie`, darunter die Entnahme nach Fläche */
const mitFlaeche = (kategorie: string) =>
  dauerbelegErrors(
    zustand,
    [
      { ...betragszeileAus(1, 1900, 100_000, 19_000, false, false), category: kategorie, zeilenKey: MIETE },
      {
        ...betragszeileAus(2, 1900, 0, 0, true, false),
        category: "privatentnahme",
        zeilenKey: ENTNAHME,
        parentKey: MIETE,
        flaeche: { business: "14,77", total: "80,42" },
      },
    ],
    "ausweis",
    false,
    119_000,
    false,
  );

describe("Kategorie je Position (#355, #2875)", () => {
  it("markiert den doppelten Satz in derselben Kategorie, nicht in einer anderen", () => {
    const amounts = ["telefon", "telefon", "internet"].map((category, i) => ({
      ...betragszeileAus(i + 1, 1900, 1000, 190, false, false),
      category,
    }));
    const fehler = dauerbelegErrors(zustand, amounts, "ausweis", false, 3570, false);
    expect(fehler["satz-2"]).toBe("Diesen Satz gibt es schon in einer Zeile darüber.");
    expect(fehler["satz-3"]).toBeNull();
  });

  it("eine Position ohne Kategorie meldet sich an ihrem Feld", () => {
    const amounts = [
      { ...betragszeileAus(1, 1900, 1000, 190, false, false), category: "telefon" },
      { ...betragszeileAus(2, 1900, 1000, 190, false, false), category: null },
    ];
    const fehler = dauerbelegErrors(zustand, amounts, "ausweis", false, 2380, false);
    expect(fehler["kategorie-1"]).toBeNull();
    expect(fehler["kategorie-2"]).toBe("Wähle die Kategorie.");
    expect(fehler).not.toHaveProperty("category");
  });

  it("eine Fläche an einer Telefonposition meldet sich an der sichtbaren Position", () => {
    expect(mitFlaeche("telefon")["flaeche-2"]).toBe(HINWEIS);
  });

  it.each(["miete", "arbeitszimmer"])("bei %s bleibt die Fläche ohne Fehler", (kategorie) => {
    expect(mitFlaeche(kategorie)["flaeche-2"]).toBeNull();
  });
});

describe("Lieferant: Länge wie auf dem Server (#355)", () => {
  const fehler = (supplierName: string) =>
    dauerbelegErrors(
      { ...zustand, supplierName },
      [{ ...betragszeileAus(1, 1900, 10_000, 1_900, false, false), category: "miete" }],
      "ausweis",
      false,
      11_900,
      false,
    ).supplier;

  it("meldet einen Namen über 200 Zeichen am Feld, statt erst beim Speichern", () => {
    expect(fehler("x".repeat(201))).toBe("Der Name hat höchstens 200 Zeichen.");
  });

  it("lässt 200 Zeichen und Leerzeichen am Rand durch", () => {
    expect(fehler(` ${"x".repeat(200)} `)).toBeNull();
  });
});

/* Vertragsbeginn („gilt ab“) im Formular (#3274) */

const termineHtml = (felder: Partial<DauerbelegState>, isNew = false) =>
  renderToStaticMarkup(
    createElement(() =>
      DauerbelegTermine({
        v: { ...zustand, ...felder },
        set: () => {},
        error: () => undefined,
        isNew,
        onTerminUngueltig: () => {},
        onEndeUngueltig: () => {},
        onStartUngueltig: () => {},
      }),
    ),
  );

const HINWEIS_VOR_BEGINN = "Der nächste Beleg liegt vor dem Vertragsbeginn.";

describe("Vertragsbeginn (gilt ab) im Formular (#3274)", () => {
  it("zeigt das Feld mit dem Wert, beim Anlegen mit dem ersten Termin vorbelegt", () => {
    const html = termineHtml({ nextDate: "2026-09-01", startDate: "2026-09-01" }, true);
    expect(html).toContain("Vertragsbeginn (gilt ab, optional)");
    expect(html).toContain('name="startDate"');
    expect(html).toContain('value="01.09.2026"');
    // Leer erlaubt: kein Pflichtfeld
    expect(html.match(/name="startDate"[^>]*/)?.[0] ?? "").not.toContain("required");
  });

  it("meldet einen Beginn nach dem Ende am Feld, nicht am Ende", () => {
    const amounts = [{ ...betragszeileAus(1, 1900, 10_000, 1_900, false, false), category: "miete" }];
    const fehler = dauerbelegErrors({ ...zustand, startDate: "2027-01-01", endDate: "2026-12-31" }, amounts, "ausweis", false, 10_000, false);
    expect(fehler.startDate).toBe("Der Vertragsbeginn liegt nach dem Ende.");
    expect(fehler.endDate).toBeNull();
    // Mit Ende nach dem Beginn ist es in Ordnung
    expect(dauerbelegErrors({ ...zustand, startDate: "2026-12-01", endDate: "2026-12-31" }, amounts, "ausweis", false, 10_000, false).startDate).toBeNull();
  });

  it("nennt einen Termin vor dem Vertragsbeginn als Hinweis, nicht als Fehler", () => {
    const html = termineHtml({ nextDate: "2026-09-01", startDate: "2026-10-01" });
    expect(html).toContain(HINWEIS_VOR_BEGINN);
    const amounts = [{ ...betragszeileAus(1, 1900, 10_000, 1_900, false, false), category: "miete" }];
    expect(dauerbelegErrors({ ...zustand, nextDate: "2026-09-01", startDate: "2026-10-01" }, amounts, "ausweis", false, 10_000, false).startDate).toBeNull();
  });

  it("ohne Termin vor dem Beginn kein Hinweis", () => {
    expect(termineHtml({ nextDate: "2026-10-01", startDate: "2026-10-01" })).not.toContain(HINWEIS_VOR_BEGINN);
    expect(termineHtml({ nextDate: "2026-10-01", startDate: "" })).not.toContain(HINWEIS_VOR_BEGINN);
  });
});

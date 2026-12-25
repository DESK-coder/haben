import { describe, expect, it } from "vitest";
import { belegartWorte, DUNNING_TEXTS, dunningTexts, mailTemplateChoices, resolveMailTemplate } from "./index.ts";

/* #3744: Eine Gutschrift, die der Kunde im Gutschriftverfahren ausgestellt hat, heißt überall „Gutschrift“ */
describe("Worte je Belegart", () => {
  it("nennt eine erhaltene Gutschrift Gutschrift, alles andere Rechnung", () => {
    expect(belegartWorte("gutschrift")).toEqual({
      wort: "Gutschrift",
      mehrzahl: "Gutschriften",
      nummer: "Nummer der Gutschrift",
      datum: "Gutschriftdatum",
      betrag: "Gutschriftbetrag",
    });
    for (const ohne of ["rechnung", null, undefined] as const) {
      expect(belegartWorte(ohne)).toEqual({
        wort: "Rechnung",
        mehrzahl: "Rechnungen",
        nummer: "Rechnungsnummer",
        datum: "Rechnungsdatum",
        betrag: "Rechnungsbetrag",
      });
    }
  });
});

describe("Vorschlagstexte der Mahnung zu einer Gutschrift", () => {
  it("sprechen in jeder Stufe von der Gutschrift und sagen sonst dasselbe", () => {
    const texte = dunningTexts("gutschrift");
    expect(texte[1].intro).toContain("Für die folgende Gutschrift konnten wir");
    expect(texte[3].intro).toContain("ist die folgende Gutschrift weiterhin offen");
    for (const stufe of [1, 2, 3] as const) {
      expect(JSON.stringify(texte[stufe])).not.toMatch(/Rechnung/);
      expect(JSON.stringify(texte[stufe]).replaceAll("Gutschrift", "Rechnung")).toBe(JSON.stringify(DUNNING_TEXTS[stufe]));
    }
  });

  it("bleiben bei einer Rechnung wie bisher", () => {
    expect(dunningTexts(null)).toEqual(DUNNING_TEXTS);
    expect(DUNNING_TEXTS[1].intro).toContain("Für die folgende Rechnung konnten wir");
  });
});

describe("E-Mail-Vorlage der Mahnung zu einer Gutschrift", () => {
  it("nimmt im Standardtext die Gutschrift", () => {
    const { subject, body } = resolveMailTemplate(null, "mahnung-2", "de", null, "gutschrift");
    expect(subject).toBe("{stufe} zur Gutschrift {nummer}");
    expect(body).toContain("unsere {stufe} zur Gutschrift {nummer} vom {datum}");
    expect(body).not.toContain("Rechnung");
  });

  it("lässt eine eigene Vorlage, wie sie ist, auch wenn nur ein Feld eigen ist", () => {
    const eigene = { "mahnung:de": { subject: "Offen: Rechnung {nummer}", body: "" } };
    const [standard] = mailTemplateChoices(eigene, [], "mahnung-1", "de", null, "gutschrift");
    expect(standard!.subject).toBe("Offen: Rechnung {nummer}");
    expect(standard!.body).toContain("zur Gutschrift {nummer}");
  });

  it("lässt auch die Vorlage des Markenprofils (#245), wie sie ist; was dort fehlt, nennt die Gutschrift", () => {
    const marke = { "mahnung-1:de": { subject: "Studio: Rechnung {nummer}", body: "" } };
    const [standard] = mailTemplateChoices(null, [], "mahnung-1", "de", marke, "gutschrift");
    expect(standard!.subject).toBe("Studio: Rechnung {nummer}");
    expect(standard!.body).toContain("zur Gutschrift {nummer}");
  });

  it("bleibt bei einer Rechnung und in den Vorlagen für Rechnungen wie bisher", () => {
    expect(resolveMailTemplate(null, "mahnung-1", "de").subject).toBe("{stufe} zur Rechnung {nummer}");
    expect(resolveMailTemplate(null, "rechnung", "de", null, "gutschrift")).toEqual(resolveMailTemplate(null, "rechnung", "de"));
  });
});

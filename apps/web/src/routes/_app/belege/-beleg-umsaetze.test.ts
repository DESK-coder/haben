import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Detail } from "./-beleg-vorschau.tsx";
import type { DocumentFormState } from "./-beleg-zustand.ts";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, search }: { children: ReactNode; search: { umsatz: string } }) => createElement("a", { href: `/bank?umsatz=${search.umsatz}` }, children),
}));
vi.mock("../../../server/functions/beleg-umsaetze.ts", () => ({ getBelegUmsaetze: vi.fn() }));
const { abstandText, UmsatzHinweis, umsatzEingaben } = await import("./-beleg-umsaetze.tsx");

// Bankumsätze am ungebuchten Beleg (#3876). Daten erfunden.
describe("Hinweis auf passende Bankumsätze", () => {
  const treffer = (id: string, gruende = ["Betrag stimmt exakt"]) => ({
    umsatz: { id, bookingDate: "2026-12-05", amount: -8560, counterpartyName: "Kartenzahlung Marktplatz", kontoId: "k", konto: "Girokonto", privat: false },
    gruende,
    nurBetrag: gruende.length === 1,
    tage: 2,
  });
  const text = (over: Partial<Parameters<typeof UmsatzHinweis>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(UmsatzHinweis, {
        umsaetze: { treffer: [treffer("u1")], belegdatum: null },
        payment: "bank",
        documentDate: "2023-12-03",
        rolle: "inhaber",
        ...over,
      }),
    );

  it("nennt Datum, Gegenüber, Betrag, Konto und Abstand mit Link zum Umsatz", () => {
    const html = text();
    expect(html).toContain('<a href="/bank?umsatz=u1">05.12.2026, Kartenzahlung Marktplatz</a>');
    expect(html).toContain("85,60");
    expect(html).toContain("Girokonto · 2 Tage nach dem Belegdatum · nur der Betrag passt, das kann Zufall sein");
  });

  it("nennt die Gründe, wenn mehr als der Betrag passt", () => {
    expect(text({ umsaetze: { treffer: [treffer("u1", ["Betrag stimmt exakt", "Name passt"])], belegdatum: null } })).toContain(
      "Betrag stimmt exakt, Name passt",
    );
  });

  it("„Buchen und zuordnen“ nur über das Geschäftskonto, für wen buchen darf, und nicht vom privaten Konto einer GbR", () => {
    const onZuordnen = () => {};
    expect(text({ onZuordnen })).toContain('aria-label="Buchen und zuordnen: 05.12.2026, Kartenzahlung Marktplatz, Girokonto"');
    expect(text({ onZuordnen, gesperrt: true })).toMatch(/<button[^>]*disabled[^>]*>Buchen und zuordnen/);
    const privat = { treffer: [{ ...treffer("u1"), umsatz: { ...treffer("u1").umsatz, privat: true } }], belegdatum: null };
    expect(text({ onZuordnen, umsaetze: privat })).toContain("Buchen und zuordnen</button>");
    expect(text({ onZuordnen, gbr: true })).toContain("Buchen und zuordnen</button>");
    for (const ohne of [
      {},
      { onZuordnen, payment: "privat" as const },
      { onZuordnen, payment: "kasse" as const },
      { onZuordnen, gbr: true, umsaetze: privat },
    ]) {
      expect(text(ohne)).not.toContain("Buchen und zuordnen");
    }
  });

  it("fragt nach dem Jahr; übernehmen kann nur, wer das Formular ändern darf", () => {
    const umsaetze = { treffer: [treffer("u1")], belegdatum: "2026-12-03" };
    const html = text({ umsaetze, onUebernehmen: () => {} });
    expect(html).toContain("Umsatz vom 05.12.2026. Ist das Belegdatum der 03.12.2026 statt 03.12.2023?");
    expect(html).toContain("übernehmen</button>");
    expect(html).not.toContain("disabled");
    expect(text({ umsaetze, gesperrt: true, onUebernehmen: () => {} })).toMatch(/<button[^>]* disabled/);
    const beratung = text({ umsaetze, rolle: "steuerberatung" });
    expect(beratung).toContain("Ist das Belegdatum der 03.12.2026");
    expect(beratung).not.toContain("<button");
    expect(beratung).not.toContain("<a ");
  });

  it("fragt bei privat und bar, ob die Bezahlung stimmt", () => {
    expect(text({ payment: "privat" })).toContain("Auf dem Geschäftskonto gibt es dazu einen Umsatz. Stimmt die Bezahlung?");
    const zwei = { treffer: [treffer("u1"), treffer("u2")], belegdatum: null };
    expect(text({ payment: "kasse", umsaetze: zwei })).toContain("gibt es dazu mehrere Umsätze. Stimmt");
    expect(text({ umsaetze: zwei })).toContain("Passende Bankumsätze");
  });

  it.each([
    [0, "am Belegdatum"],
    [1, "1 Tag nach dem Belegdatum"],
    [-12, "12 Tage vor dem Belegdatum"],
    [1098, "1.098 Tage nach dem Belegdatum"],
  ])("Abstand %i", (tage, erwartet) => expect(abstandText(tage)).toBe(erwartet));
});

describe("umsatzEingaben", () => {
  const eingaben = (f: Partial<DocumentFormState> = {}, data: { status?: string; zustand?: string } = {}) =>
    umsatzEingaben(
      {
        supplierName: "Fachbuch Musterstadt",
        supplierContactId: null,
        invoiceNumber: "F-2001",
        documentDate: "2026-12-03",
        dueDate: "",
        payment: "bank",
        belegBetrag: 8560,
        foreign: false,
        running: false,
        ...f,
      } as DocumentFormState,
      { document: { id: "b", status: data.status ?? "neu" }, zustand: data.zustand ?? "neu" } as unknown as Detail,
    );

  it("nimmt den Stand des Formulars", () => {
    expect(eingaben()).toMatchObject({ id: "b", gross: 8560, documentDate: "2026-12-03", dueDate: null, payment: "bank" });
  });

  it("sucht nicht ohne Betrag oder Datum, bei Fremdwährung und während der Auslesung", () => {
    for (const f of [{ belegBetrag: null }, { belegBetrag: 0 }, { documentDate: "" }, { foreign: true }, { running: true }]) expect(eingaben(f)).toBeNull();
  });

  it("sucht nicht an gebuchten, wartenden, abgelegten und in Vorlagen übernommenen Belegen", () => {
    for (const d of [{ status: "gebucht" }, { status: "wartend" }, { zustand: "abgelegt" }, { zustand: "in_vorlage" }]) expect(eingaben({}, d)).toBeNull();
  });
});

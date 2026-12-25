import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Detail } from "./-beleg-vorschau.tsx";
import type { DocumentFormState } from "./-beleg-zustand.ts";

/* Hinweis auf Bankumsätze im Formular (#3876): Wettlauf der Anfragen, veralteter Stand, Rolle, Fokus. Daten erfunden. */

// Server als steuerbare Attrappe: Jede Anfrage wartet, bis der Test sie beantwortet
const anfragen: { data: { gross: number }; antwort: (u: unknown) => void; fehler: (e: Error) => void }[] = [];
const laden = ({ data }: { data: { gross: number } }) => new Promise((antwort, fehler) => anfragen.push({ data, antwort, fehler }));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({ Link: ({ children }: { children: ReactNode }) => createElement("a", null, children) }));
vi.mock("../../../server/functions/beleg-umsaetze.ts", () => ({ getBelegUmsaetze: laden }));
const { BelegUmsaetze } = await import("./-beleg-umsaetze.tsx");

interface Knoten {
  nodeType: number;
  tagName?: string;
  data?: string;
  children: Knoten[];
  parentNode: Knoten | null;
  attributes: Record<string, string>;
  className?: string;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  addEventListener(): void;
  removeEventListener(): void;
  appendChild(child: Knoten): Knoten;
  insertBefore(child: Knoten, before: Knoten | null): Knoten;
  removeChild(child: Knoten): Knoten;
  compareDocumentPosition(other: Knoten): number;
  get textContent(): string;
  set textContent(value: string);
}

function knoten(nodeType: number, tagName?: string, data?: string): Knoten {
  const self: Knoten = {
    nodeType,
    tagName,
    data,
    children: [],
    parentNode: null,
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    addEventListener() {},
    removeEventListener() {},
    appendChild(child) {
      return this.insertBefore(child, null);
    },
    insertBefore(child, before) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const index = before ? this.children.indexOf(before) : -1;
      if (index === -1) this.children.push(child);
      else this.children.splice(index, 0, child);
      return child;
    },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index !== -1) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    compareDocumentPosition(other) {
      if (this.parentNode && other.parentNode === this.parentNode) {
        return this.parentNode.children.indexOf(this) < this.parentNode.children.indexOf(other) ? 4 : 2;
      }
      return 0;
    },
    get textContent() {
      if (this.nodeType === 3) return this.data ?? "";
      return this.children.map((c) => c.textContent).join("");
    },
    set textContent(value) {
      this.children = value ? [knoten(3, undefined, value)] : [];
    },
  };
  return self;
}

const fokus = vi.fn();
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const document = {
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: (tag: string) => knoten(1, tag),
    createElementNS: (_ns: string, tag: string) => knoten(1, tag),
    createTextNode: (text: string) => knoten(3, undefined, text),
    querySelector: (selektor: string) => (selektor === 'input[data-fund="documentDate"]' ? { focus: fokus } : null),
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { event: undefined, document, addEventListener: () => {}, removeEventListener: () => {} });
  vi.useFakeTimers();
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  anfragen.length = 0;
  fokus.mockClear();
});

const umsaetze = (name: string, belegdatum: string | null = null) => ({
  belegdatum,
  treffer: [
    {
      umsatz: { id: name, bookingDate: "2026-12-05", amount: -8560, counterpartyName: name, kontoId: "k", konto: "Girokonto" },
      gruende: ["Betrag stimmt exakt"],
      nurBetrag: true,
      tage: 2,
    },
  ],
});
const alle = (k: Knoten): Knoten[] => [k, ...k.children.flatMap(alle)];
const gesperrt = (k: Knoten | undefined) => (k ? "disabled" in k.attributes : null);
// So merkt sich @tanstack/redact den Handler am Element
const klick = (k: Knoten) => act(async () => (k as unknown as { __h: { onClick: { c: () => void } } }).__h.onClick.c());

async function formular(start: Partial<DocumentFormState> = {}, { gbr = false } = {}) {
  const container = knoten(1, "div");
  Object.assign(container, { nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", addEventListener: () => {}, removeEventListener: () => {} });
  Object.assign(container, { ownerDocument: globalThis.document });
  const root = createRoot(container as unknown as HTMLElement);
  const setDocumentDate = vi.fn();
  // let: Stand des Formulars, jede Eingabe ersetzt ihn
  let f = {
    ...{ supplierName: "Fachbuch Musterstadt", supplierContactId: null, invoiceNumber: "F-2001", documentDate: "2023-12-03", dueDate: "" },
    ...{ payment: "bank", belegBetrag: 8560, foreign: false, running: false, readOnly: false, fieldsDisabled: false },
    ...{ touch: (fn: unknown) => fn, setDocumentDate },
    ...start,
  } as unknown as DocumentFormState;
  const data = { document: { id: "b", status: "neu" }, zustand: "neu", gbrPartners: gbr ? [] : null } as unknown as Detail;
  const tippe = async (neu: Partial<DocumentFormState> = {}) => {
    f = { ...f, ...neu };
    await act(async () => root.render(createElement(BelegUmsaetze, { f, data, onZuordnen: gbr ? () => {} : undefined })));
  };
  await tippe();
  return {
    tippe,
    setDocumentDate,
    text: () => container.textContent,
    region: () => container.children[0]!,
    knopf: () => alle(container).find((k) => k.tagName === "button"),
    link: () => alle(container).some((k) => k.tagName === "a"),
    ende: () => act(async () => root.unmount()),
  };
}
const warte = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const antworte = (nr: number, u: unknown) => act(async () => anfragen[nr]!.antwort(u));

describe("Bankumsätze im Belegformular", () => {
  it("fragt mit der Fälligkeit aus dem Formular", async () => {
    const seite = await formular({ dueDate: "2026-12-04" });
    await warte(0);
    expect(anfragen[0]!.data).toMatchObject({ dueDate: "2026-12-04" });
    await seite.ende();
  });

  it("verwirft die späte Antwort auf eine überholte Eingabe", async () => {
    const seite = await formular();
    await warte(0);
    await seite.tippe({ belegBetrag: 4000 });
    await warte(400);
    expect(anfragen.map((a) => a.data.gross)).toEqual([8560, 4000]);
    await antworte(1, umsaetze("Neu"));
    await antworte(0, umsaetze("Alt"));
    expect(seite.text()).toContain("Neu");
    expect(seite.text()).not.toContain("Alt");
    await seite.ende();
  });

  it("zeigt beim Tippen den vorigen Stand als veraltet und sperrt übernehmen", async () => {
    const seite = await formular();
    await warte(0);
    await antworte(0, umsaetze("Marktplatz", "2026-12-03"));
    expect(gesperrt(seite.knopf())).toBe(false);
    await seite.tippe({ invoiceNumber: "F-20011" });
    expect(seite.text()).toContain("Marktplatz");
    expect(seite.region().attributes["aria-busy"]).toBe("true");
    expect(gesperrt(seite.knopf())).toBe(true);
    await warte(399);
    expect(anfragen).toHaveLength(1);
    await warte(1);
    await antworte(1, umsaetze("Marktplatz", "2026-12-03"));
    expect(gesperrt(seite.knopf())).toBe(false);
    await seite.ende();
  });

  it("übernehmen setzt das Datum und den Fokus in das Feld", async () => {
    const seite = await formular();
    await warte(0);
    await antworte(0, umsaetze("Marktplatz", "2026-12-03"));
    await klick(seite.knopf()!);
    expect(seite.setDocumentDate).toHaveBeenCalledWith("2026-12-03");
    expect(fokus).toHaveBeenCalledOnce();
    await seite.ende();
  });

  it("GbR: kein „Buchen und zuordnen“ am Umsatz eines privaten Kontos", async () => {
    const seite = await formular({}, { gbr: true });
    await warte(0);
    const vom = umsaetze("Marktplatz");
    await antworte(0, { ...vom, treffer: vom.treffer.map((t) => ({ ...t, umsatz: { ...t.umsatz, privat: true } })) });
    expect(seite.text()).toContain("Marktplatz");
    expect(seite.knopf()).toBeUndefined();
    await seite.ende();
  });

  it("schreibgeschützt ohne Link und ohne übernehmen", async () => {
    const seite = await formular({ readOnly: true, fieldsDisabled: true });
    await warte(0);
    await antworte(0, umsaetze("Marktplatz", "2026-12-03"));
    expect(seite.text()).toContain("Ist das Belegdatum");
    expect(seite.link()).toBe(false);
    expect(seite.knopf()).toBeUndefined();
    await seite.ende();
  });

  it("ein Fehler blendet den Hinweis aus, die Live-Region bleibt", async () => {
    const seite = await formular();
    await warte(0);
    await antworte(0, umsaetze("Marktplatz"));
    await seite.tippe({ belegBetrag: 4000 });
    await warte(400);
    await act(async () => anfragen[1]!.fehler(new Error("weg")));
    expect(seite.text()).toBe("");
    expect(seite.region().attributes["aria-live"]).toBe("polite");
    expect(seite.region().attributes["aria-busy"]).toBeUndefined();
    await seite.ende();
  });

  it("während der Auslesung verschwindet der Hinweis, danach gilt er wieder ohne Sperre", async () => {
    const seite = await formular();
    await warte(0);
    await antworte(0, umsaetze("Marktplatz"));
    await seite.tippe({ belegBetrag: null as unknown as number });
    expect(seite.text()).toBe("");
    await seite.tippe({ belegBetrag: 8560 });
    expect(seite.text()).toContain("Marktplatz");
    await seite.ende();
  });
});

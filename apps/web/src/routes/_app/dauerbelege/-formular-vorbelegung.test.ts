import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  context: { rechtsform: "einzelunternehmen" },
  initial: null as { nextDate: string; startDate: string | null } | null,
}));

vi.mock("../../../server/functions/dauerbelege.ts", () => ({
  getDauerbelegForm: vi.fn(),
  saveDauerbeleg: vi.fn(),
}));
// Das Formular selbst prüft DauerbelegForm.test.ts; hier zählt, was neu.tsx ihm vorbelegt
vi.mock("../../../components/DauerbelegForm.tsx", () => ({
  DAUERBELEG_FORM_ID: "dauerbeleg-form",
  DauerbelegForm: (props: { initial: { nextDate: string; startDate: string | null } }) => {
    state.initial = props.initial;
    return createElement("div", null, "Formular");
  },
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    useLoaderData: () => state.data,
    useRouteContext: () => state.context,
  }),
  useNavigate: () => async () => {},
  Link: ({ children, to }: { children: ReactNode; to: string }) => createElement("a", { href: to }, children),
}));

import { Route } from "./neu.tsx";

/* Vorbelegung im Formular „Neuer Dauerbeleg“: Vertragsbeginn trägt den ersten Termin (#3274) */

const render = () => renderToStaticMarkup(createElement((Route as unknown as { options: { component: ComponentType } }).options.component));

describe("Neuer Dauerbeleg: Vertragsbeginn ist mit dem ersten Termin vorbelegt (#3274)", () => {
  beforeEach(() => {
    state.initial = null;
    state.data = { suppliers: [], categories: [], kleinunternehmer: false, today: "2026-09-15" };
  });

  it("belegt Vertragsbeginn und ersten Termin mit dem ersten Tag des nächsten Monats vor", () => {
    render();
    expect(state.initial?.nextDate).toBe("2026-10-01");
    expect(state.initial?.startDate).toBe("2026-10-01");
  });

  it("übernimmt über den Jahreswechsel dasselbe Datum in den Vertragsbeginn", () => {
    state.data = { suppliers: [], categories: [], kleinunternehmer: false, today: "2026-12-15" };
    render();
    expect(state.initial?.nextDate).toBe("2027-01-01");
    expect(state.initial?.startDate).toBe("2027-01-01");
  });
});

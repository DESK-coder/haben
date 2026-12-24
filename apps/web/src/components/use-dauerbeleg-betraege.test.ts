import { describe, expect, it, vi } from "vitest";
import { leererDauerbeleg } from "../lib/dauerbeleg-werte.ts";

/* Positionen im Dauerbeleg-Formular ohne DOM: useState hält den Wert in einer Variablen, Updates gelten beim nächsten Rendern. */

const zustand = vi.hoisted(() => ({ werte: [] as unknown[], index: 0 }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useRef: (current: unknown) => ({ current }),
  useState: (init: unknown) => {
    const i = zustand.index++;
    if (!(i in zustand.werte)) zustand.werte[i] = typeof init === "function" ? (init as () => unknown)() : init;
    return [zustand.werte[i], (neu: unknown) => (zustand.werte[i] = typeof neu === "function" ? (neu as (p: unknown) => unknown)(zustand.werte[i]) : neu)];
  },
}));

const { useBetraege } = await import("./use-dauerbeleg-betraege.ts");

describe("Position hinzufügen", () => {
  it("übernimmt Kategorie und eigenes Konto der letzten Position mit dem nächsten freien Satz (#3673)", () => {
    const initial = {
      ...leererDauerbeleg("2026-08-01"),
      taxShown: true,
      amounts: [{ taxRate: 1900 as const, net: 2_000, tax: 380, category: "telefon", ownAccountId: "mobil" }],
    };
    const rendern = () => {
      zustand.index = 0;
      return useBetraege(initial);
    };
    rendern().addRate();
    expect(rendern().amounts).toMatchObject([
      { taxRate: 1900, category: "telefon", ownAccountId: "mobil" },
      { taxRate: 700, category: "telefon", ownAccountId: "mobil" },
    ]);
  });
});

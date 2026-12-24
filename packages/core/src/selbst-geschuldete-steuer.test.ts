import { describe, expect, it } from "vitest";
import { documentSplitPosting } from "./document-split.ts";
import type { InvoiceTotals } from "./invoice.ts";
import { euerAusZeilen, leereEuerAusJournal } from "./journal-euer.ts";
import { zahlungsAnteil } from "./journal-euer-zahlung.ts";
import { ACCOUNTS } from "./posting.ts";

describe.each(["SKR03", "SKR04"] as const)("§ 13b, Leistung noch nicht ausgeführt: Teilzahlung (%s)", (kr) => {
  // Bis zur Freigabe steht die Steuer auf 1725/3865 und die Vorsteuer daraus auf dem Zwischenkonto (#2181). Die Steuer ist
  // mit 19,00 € höher als jede Position: Ein Rundungsrest gehört trotzdem in den Aufwand
  it.each([
    ["ohne Vorsteuerabzug", 0],
    ["mit halbem Vorsteuerabzug", 5_000],
    ["mit vollem Vorsteuerabzug", 10_000],
  ] as const)("%s: der Rundungsrest im Aufwand", (_name, anteil) => {
    const kategorien = ["software", "geldverkehr", "werbung", "edv", "buero", "porto", "telefon", "fortbildung", "beratung", "sonstiges"] as const;
    const totals: InvoiceTotals = { net: 10_000, tax: 1_900, gross: 10_000, taxes: [{ rate: 1900, base: 10_000, tax: 1_900 }] };
    const positionen = kategorien.map((category) => ({ category, taxRate: 1900 as const, net: 1_000, tax: 190 }));
    const lines = documentSplitPosting(totals, positionen, kr, "einzelunternehmen", "bank", anteil, "eu", false, true);
    expect(lines.some((l) => l.account === ACCOUNTS[kr].ustRcNochNichtEntstanden)).toBe(true);
    const offen = lines.filter((l) => l.account === ACCOUNTS[kr].verbindlichkeiten);
    const gesamt = offen.reduce((s, l) => s + l.debit - l.credit, 0);
    const uebrige = lines.filter((l) => !offen.includes(l));
    for (const [bezahlt, rest] of [
      [5_002, 502],
      [4_998, 498],
    ] as const) {
      const { zeilen } = euerAusZeilen(kr, zahlungsAnteil(kr, uebrige, gesamt, -bezahlt), "sonst", leereEuerAusJournal());
      expect(zeilen.vereinnahmteUst ?? 0).toBe(0);
      expect(Object.values(zeilen).sort()).toEqual([...kategorien.slice(1).map(() => 500), rest].sort());
    }
  });
});

import { describe, expect, it } from "vitest";
import { belegUmsaetze, jahrVomUmsatz } from "./beleg-umsatz.ts";
import type { OpenItem } from "./matching.ts";

/* Bankumsätze am ungebuchten Beleg (#3876). Daten erfunden, Beispiel aus dem Issue. */

const beleg = (rest: Partial<OpenItem> = {}): OpenItem => ({
  type: "document",
  id: "beleg",
  number: "F-2001",
  date: "2026-12-03",
  open: -8560,
  partyName: "Fachbuch Musterstadt",
  partyIbans: [],
  ...rest,
});
const umsatz = (
  id: string,
  bookingDate = "2026-12-05",
  rest: { counterpartyName?: string; amount?: number; purpose?: string; counterpartyIban?: string } = {},
) => ({
  id,
  bookingDate,
  amount: -8560,
  counterpartyName: "Kartenzahlung Marktplatz",
  purpose: "",
  ...rest,
});
const ids = (treffer: { umsatz: { id: string } }[]) => treffer.map((t) => t.umsatz.id);

describe("belegUmsaetze", () => {
  it("nennt Gründe und den Abstand zum Belegdatum", () => {
    const [treffer] = belegUmsaetze(beleg(), [umsatz("a", "2026-12-15", { counterpartyName: "Fachbuch Musterstadt" })], "bank").treffer;
    expect(treffer).toMatchObject({ tage: 12, gruende: ["Betrag stimmt exakt", "Name passt"], nurBetrag: false });
  });

  it("kennzeichnet, wenn nur der Betrag passt; eine Zahlung vor dem Belegdatum zählt negativ", () => {
    const [treffer] = belegUmsaetze(beleg(), [umsatz("a", "2026-11-03")], "bank").treffer;
    expect(treffer).toMatchObject({ tage: -30, gruende: ["Betrag stimmt exakt"], nurBetrag: true });
  });

  it("lässt andere Beträge weg, auch Teilbeträge mit Belegnummer", () => {
    const teil = umsatz("teil", "2026-12-05", { amount: -4000, purpose: "F-2001" });
    expect(belegUmsaetze(beleg(), [teil, umsatz("eingang", "2026-12-05", { amount: 8560 })], "bank").treffer).toEqual([]);
  });

  it("zeigt an einer Gutschrift passende Eingänge", () => {
    expect(ids(belegUmsaetze(beleg({ open: 8560 }), [umsatz("ab"), umsatz("zu", "2026-12-05", { amount: 8560 })], "bank").treffer)).toEqual(["zu"]);
  });

  it("zeigt höchstens drei, die besten zuerst", () => {
    const { treffer } = belegUmsaetze(
      beleg(),
      [umsatz("fern", "2026-10-01"), umsatz("nah"), umsatz("naeher", "2026-12-04"), umsatz("name", "2026-10-01", { counterpartyName: "Fachbuch Musterstadt" })],
      "bank",
    );
    expect(ids(treffer)).toEqual(["name", "naeher", "nah"]);
  });

  it.each(["privat", "kasse"] as const)("verlangt bei %s mehr als Betrag und Datum", (payment) => {
    const mitName = umsatz("name", "2026-12-05", { counterpartyName: "Fachbuch Musterstadt" });
    const mitIban = umsatz("iban", "2026-12-05", { counterpartyIban: "DE12 5001 0517 0648 4898 90" });
    const posten = beleg({ partyIbans: ["DE12500105170648489890"] });
    expect(ids(belegUmsaetze(posten, [umsatz("datum"), mitName, mitIban], payment).treffer)).toEqual(["iban", "name"]);
  });
});

describe("Jahr des Belegdatums", () => {
  const frage = (date: string, umsaetze = [umsatz("a")], payment: "bank" | "privat" = "bank") => belegUmsaetze(beleg({ date }), umsaetze, payment).belegdatum;

  it("schlägt im Beispiel den 03.12.2026 statt 03.12.2023 vor", () => {
    expect(frage("2023-12-03")).toBe("2026-12-03");
  });

  it("fragt nicht bei zwei passenden Umsätzen, auch wenn sie weit auseinander liegen", () => {
    expect(frage("2023-12-03", [umsatz("a"), umsatz("b", "2025-01-10")])).toBeNull();
  });

  it("fragt nicht, wenn das eingetragene Jahr passt, und nicht bei privat oder bar", () => {
    expect(frage("2026-12-03")).toBeNull();
    expect(frage("2023-12-03", [umsatz("a", "2026-12-05", { counterpartyName: "Fachbuch Musterstadt" })], "privat")).toBeNull();
  });

  it("nimmt das Vorjahr, wenn die Zahlung über den Jahreswechsel geht", () => {
    expect(jahrVomUmsatz("2023-12-28", "2027-01-05")).toBe("2026-12-28");
  });

  it("gilt vom selben Tag bis 60 Tage danach", () => {
    expect(jahrVomUmsatz("2023-12-05", "2026-12-05")).toBe("2026-12-05");
    expect(jahrVomUmsatz("2023-10-06", "2026-12-05")).toBe("2026-10-06");
    expect(jahrVomUmsatz("2023-10-05", "2026-12-05")).toBeNull();
    expect(jahrVomUmsatz("2023-12-06", "2026-12-05")).toBeNull();
    // Mit dem eingetragenen Jahr: 60 Tage passen noch
    expect(jahrVomUmsatz("2026-10-06", "2026-12-05")).toBeNull();
  });

  it("schlägt keinen 29. Februar vor, den es nicht gibt", () => {
    expect(jahrVomUmsatz("2024-02-29", "2026-03-02")).toBeNull();
    expect(jahrVomUmsatz("2024-02-29", "2028-03-02")).toBe("2028-02-29");
  });
});

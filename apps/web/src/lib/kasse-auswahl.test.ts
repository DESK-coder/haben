import { describe, expect, it } from "vitest";
import { kasseDateiAdresse, kasseWahl, kasseWahlAusAbfrage } from "./kasse-auswahl.ts";

describe("Zeitraum des Kassenbuchs in der Adresse (#3363)", () => {
  it.each([
    ["jahr", "2026-01-01", "2026-12-31"],
    ["q4", "2026-10-01", "2026-12-31"],
    ["m2", "2026-02-01", "2026-02-28"],
  ])("%s: Seite und Download meinen dieselben Tage", (art, von, bis) => {
    const wahl = kasseWahl({ jahr: 2026, zeitraum: art });
    expect(wahl.zeitraum).toEqual({ von, bis });
    const adresse = new URL(kasseDateiAdresse("pdf", wahl), "http://haben.test");
    expect(adresse.pathname).toBe("/api/kasse/pdf");
    expect(kasseWahlAusAbfrage(adresse.searchParams)).toEqual(wahl);
  });

  it("lehnt unbekannte Zeiträume und Jahre ab", () => {
    for (const abfrage of ["jahr=2026&zeitraum=m13", "jahr=1999", "jahr=abc", "jahr="]) {
      expect(kasseWahlAusAbfrage(new URLSearchParams(abfrage)), abfrage).toBeNull();
    }
  });
});

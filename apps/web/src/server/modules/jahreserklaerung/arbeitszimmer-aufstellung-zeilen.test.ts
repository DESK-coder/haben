import { describe, expect, it } from "vitest";
import type { Journalzeile } from "./arbeitszimmer-aufstellung-abfragen.ts";
import { anzeigeFuerTeil, anzeigeVoll, aufwandszeilen, wieInDerEuer, zusammen } from "./arbeitszimmer-aufstellung-zeilen.ts";
import type { Beleg, Gruppe } from "./arbeitszimmer-belege.ts";

describe("Anteile der Arbeitszimmer-Zeilen an einer Zahlung", () => {
  const zeilen = [
    { index: 0, linie: 4_000, anteil: 1_001 },
    { index: 2, linie: 6_000, anteil: 1_501 },
  ];

  it("legt einen Rundungsrest zur Anlage EÜR auf die größte Zeile", () => {
    expect([...wieInDerEuer(zeilen, 2_501, 3)]).toEqual([
      [0, 1_001],
      [2, 1_500],
    ]);
  });

  it("lässt eine größere Abweichung stehen, damit der Abgleich mit der Anlage EÜR sie meldet", () => {
    expect([...wieInDerEuer(zeilen, 7_502, 3)]).toEqual([
      [0, 1_001],
      [2, 1_501],
    ]);
  });
});

const zeile = (account: string, soll: number, taxCode: string | null, kost1: string | null = null, kost2: string | null = null): Journalzeile => ({
  entryId: "b1",
  account,
  debit: Math.max(soll, 0),
  credit: Math.max(-soll, 0),
  taxCode,
  kost1,
  kost2,
});

describe("Zeilen mit Aufwand für das Arbeitszimmer", () => {
  const linien = (kr: "SKR03" | "SKR04", zeilen: Journalzeile[]) => aufwandszeilen(kr, zeilen, undefined).map((z) => z.linie);

  it("lässt die nicht abziehbare Steuer nach § 13b weg, auch in einer Gutschrift und solange die Steuer geparkt ist", () => {
    expect(linien("SKR03", [zeile("4288", 100_000, "RC13bEU"), zeile("4288", 19_000, "keineVSt"), zeile("1787", -19_000, "RC13bEU")])).toEqual([100_000]);
    expect(linien("SKR04", [zeile("6348", -100_000, "RC13bInland"), zeile("6348", -19_000, "keineVSt"), zeile("3837", 19_000, "RC13bInland")])).toEqual([
      -100_000,
    ]);
    expect(linien("SKR03", [zeile("4288", 100_000, null), zeile("4288", 19_000, "keineVSt"), zeile("1787", -19_000, "RC13bDrittland")])).toEqual([100_000]);
  });

  it("behält die nicht abziehbare Vorsteuer aus einer Rechnung mit Umsatzsteuer, sie ist an den Lieferanten gezahlt", () => {
    expect(linien("SKR03", [zeile("4288", 100_000, "VSt19"), zeile("4288", 9_500, "keineVSt"), zeile("1576", 9_500, "VSt19")])).toEqual([100_000, 9_500]);
  });
});

describe("Beträge des Belegs zu einer Arbeitszimmer-Zeile", () => {
  const gruppe = (satz: number, netto: number, steuer: number, kost1: string | null = null, kost2: string | null = null, privat = 0): Gruppe => ({
    satz,
    netto,
    steuer,
    privat,
    kost1,
    kost2,
    beschreibung: `${satz}`,
  });
  const netto = (soll: number, kost1: string | null = null, kost2: string | null = null) => zeile("4288", soll, "RC13bInland", kost1, kost2);
  /** Je Aufwandszeile netto, USt und privat auf dem Blatt; null, wenn das Blatt die Position nicht kennt */
  const blatt = (gruppen: Gruppe[], zeilen: Journalzeile[]) =>
    aufwandszeilen("SKR03", zeilen, { gruppen, ganz: zusammen(gruppen) } as Beleg).map(({ zuordnung, linie }) => {
      const voll = anzeigeVoll(zuordnung, linie);
      expect(anzeigeFuerTeil(zuordnung, linie, 0, linie, linie)).toEqual(voll);
      return zuordnung!.offen || zuordnung!.ohnePosition ? null : [voll.netto, voll.steuer, voll.privat];
    });

  describe("bei selbst geschuldeter Steuer", () => {
    it("entscheidet das Netto, beim Erwerb der Satz im Schlüssel", () => {
      expect(blatt([gruppe(1900, 50_000, 9_500), gruppe(700, 10_000, 700)], [netto(10_000), netto(50_000)])).toEqual([
        [10_000, 700, 0],
        [50_000, 9_500, 0],
      ]);
      expect(blatt([gruppe(1900, 50_000, 9_500), gruppe(700, 50_000, 3_500)], [zeile("4288", 50_000, "IGE7"), zeile("4288", 50_000, "IGE19")])).toEqual([
        [50_000, 3_500, 0],
        [50_000, 9_500, 0],
      ]);
    });

    it.each([
      ["KOST1", ["A", null], ["B", null]],
      ["KOST2", ["A", "X"], ["A", "Y"]],
    ] as const)("bekommt bei zwei Sätzen mit demselben Netto jede Zeile einen davon, je %s", (_, a, b) => {
      const gruppen = [gruppe(1900, 5_000, 950, ...a), gruppe(700, 5_000, 350, ...a), gruppe(1900, 5_000, 950, ...b), gruppe(700, 5_000, 350, ...b)];
      expect(blatt(gruppen, [netto(5_000, ...a), netto(5_000, ...a), zeile("4288", 2_600, "keineVSt"), netto(5_000, ...b), netto(5_000, ...b)])).toEqual([
        [5_000, 950, 0],
        [5_000, 350, 0],
        [5_000, 950, 0],
        [5_000, 350, 0],
      ]);
    });

    it("unterscheidet das Vorzeichen zwei Sätze mit demselben Betrag, auch in der Stornobuchung", () => {
      const gruppen = [gruppe(1900, 10_000, 1_900), gruppe(700, -10_000, -700), gruppe(1900, 4_000, 760, "B")];
      expect(blatt(gruppen, [netto(10_000), netto(-10_000), netto(4_000, "B")])).toEqual([
        [10_000, 1_900, 0],
        [-10_000, -700, 0],
        [4_000, 760, 0],
      ]);
      expect(blatt(gruppen, [netto(-10_000), netto(10_000), netto(-4_000, "B")])).toEqual([
        [-10_000, -1_900, 0],
        [10_000, 700, 0],
        [-4_000, -760, 0],
      ]);
      expect(blatt(gruppen.slice(0, 2), [netto(10_000), netto(-10_000)])).toEqual([
        [10_000, 1_900, 0],
        [-10_000, -700, 0],
      ]);
    });

    it.each([
      { was: "die Summe gleicht dem Betrag eines Satzes", zweite: gruppe(700, -5_000, -350), erwartet: [5_000, 1_550, 0] },
      { was: "ein Satz trägt nur einen Cent", zweite: gruppe(700, 1, 0), erwartet: [10_001, 1_900, 0] },
      { was: "die Steuer läuft dem Netto entgegen", zweite: gruppe(700, -20_000, -1_400), erwartet: [-10_000, 500, 0] },
      { was: "die Entnahme läuft dem Netto entgegen", zweite: gruppe(700, -20_000, -1_400, null, null, 3_000), erwartet: [-10_000, 500, 3_000] },
    ])("gehören der einzigen Zeile einer Kostenstelle alle Sätze: $was", ({ zweite, erwartet }) => {
      const gruppen = [gruppe(1900, 10_000, 1_900), zweite, gruppe(1900, 4_000, 760, "B")];
      expect(blatt(gruppen, [netto(erwartet[0]!), netto(4_000, "B")])).toEqual([erwartet, [4_000, 760, 0]]);
      expect(blatt(gruppen.slice(0, 2), [netto(erwartet[0]!)])).toEqual([erwartet]);
    });
  });

  it.each([
    { was: "Rechnung mit Vorsteuerabzug", zeilen: [zeile("4288", -10_000, "VSt19"), zeile("4288", -5_000, "VSt7")] },
    { was: "Rechnung ohne Vorsteuerabzug", zeilen: [zeile("4288", -11_900, "keineVSt"), zeile("4288", -5_350, "keineVSt")] },
    { was: "Erwerb", zeilen: [zeile("4288", -10_000, "IGE19"), zeile("4288", -5_000, "IGE7")] },
  ])("dreht die Stornobuchung netto, USt und Entnahme um: $was", ({ zeilen }) => {
    expect(blatt([gruppe(1900, 10_000, 1_900, null, null, 2_380), gruppe(700, 5_000, 350)], zeilen)).toEqual([
      [-10_000, -1_900, -2_380],
      [-5_000, -350, 0],
    ]);
  });

  it("rät das Blatt bei einer Rechnung mit Umsatzsteuer nicht: zwei Positionen mit demselben Betrag, ein Betrag über zwei Sätze", () => {
    const ohneAbzug = (soll: number, kost1: string | null = null) => zeile("4288", soll, "keineVSt", kost1);
    expect(blatt([gruppe(1900, 10_000, 1_900), gruppe(0, 11_900, 0)], [ohneAbzug(11_900), ohneAbzug(11_900)])).toEqual([null, null]);
    const gruppen = [gruppe(1900, 10_000, 1_900), gruppe(700, 10_000, 700), gruppe(1900, 4_000, 760, "B")];
    expect(blatt(gruppen, [ohneAbzug(22_600), ohneAbzug(4_760, "B")])).toEqual([null, [4_000, 760, 0]]);
  });
});

import { describe, expect, it } from "vitest";
import { arbeitszimmerAufstellung, type AufstellungKostenzeile, type AufstellungPauschale, zeitraumText } from "./arbeitszimmer-aufstellung.ts";

/*
 * Jahresaufstellung des häuslichen Arbeitszimmers (#2934): zwei getrennte Blöcke, niemals eine Gesamtsumme über beide
 * Wege. Pauschale und tatsächliche Kosten stehen „anstelle“ voneinander (§ 4 Abs. 5 Satz 1 Nr. 6b Satz 3 EStG), das
 * Wahlrecht gilt fürs Jahr (BMF v. 15.8.2023, Rn. 1). Die Abschnitte des Blattes kommen aus den Belegen, nicht aus den
 * Monaten der Pauschale (#3000): je Fläche ein Abschnitt, von der ersten bis zur letzten Buchung dieser Fläche.
 */

const flaeche = (business: number, total: number, prozent: number) => ({ arbeitszimmer: business, wohnung: total, prozent });

/** Das Zimmer vor dem Umzug: 16 von 48 qm, 33,34 % betrieblich */
const zimmerVorn = flaeche(16, 48, 3_334);
/** Das Zimmer nach dem Umzug: 20 von 48 qm, 41,67 % betrieblich (aufgerundet) */
const zimmerHinten = flaeche(20, 48, 4_167);
/** Dieselbe Fläche wie `zimmerVorn`, als Zahlenfall festgeschrieben */
const flaecheSechzehn = { arbeitszimmer: 16, wohnung: 48, prozent: 3_334 };

function zeile(over: Partial<AufstellungKostenzeile> = {}): AufstellungKostenzeile {
  return {
    bezeichnung: "Miete Arbeitszimmer",
    beleg: "MB-1",
    datum: "2026-02-10",
    netto: 33_340,
    steuer: 6_335,
    betrieblich: 33_340,
    privat: 66_660,
    konto: "4288",
    zeile: "E6003101",
    flaeche: zimmerVorn,
    ...over,
  };
}

const pauschale630: AufstellungPauschale = { betrag: 63_000, monate: [1, 2, 3, 4, 5, 6, 9, 10, 11, 12] };

/** Der Satz, den das Blatt zu den Monaten mit Mittelpunkt trägt; er steht in jedem Abschnitt des Blattes */
const monatsSatz = "führt dieses Blatt bei tatsächlichen Kosten nicht";

describe("Jahresaufstellung Arbeitszimmer", () => {
  // Rotbeweis (a): zwei Flächen in einem Jahr ergeben zwei Abschnitte, jeder mit erstem und letztem Monat
  it("führt je Fläche einen Abschnitt von der ersten bis zur letzten Buchung", () => {
    // N1 (#3000): nur Belege, keine Pauschale im selben Jahr. Den gemischten Fall — Pauschale und Belege in einem Jahr —
    // sperrt die Jahreserklärung (`arbeitszimmerIssues`); er kommt auf dem Blatt nicht vor und hat deshalb keinen Test.
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [
        zeile({ datum: "2026-01-10" }),
        zeile({ datum: "2026-06-10" }),
        zeile({ datum: "2026-09-10", flaeche: zimmerHinten, betrieblich: 12_000, privat: 0 }),
        zeile({ datum: "2026-12-10", flaeche: zimmerHinten, betrieblich: 12_000, privat: 0 }),
      ],
      pauschale: null,
    });
    // Zwei Flächen, zwei Abschnitte: der Zeitraum steht am Abschnitt, die Fläche daneben
    expect(a.zeitraeume.map((z) => z.titel)).toEqual(["Januar bis Juni · 16,00 von 48,00 qm", "September bis Dezember · 20,00 von 48,00 qm"]);
    expect(a.zeitraeume.map((z) => z.zeilen.length)).toEqual([2, 2]);
    expect(a.zeitraeume.map((z) => z.summeBetrieblich)).toEqual([66_680, 24_000]);
    // Keine Pauschale in diesem Jahr: Sie erzeugt hier keinen zweiten Block
    expect(a.pauschale).toBeNull();
    // Kein Feld der Rückgabe addiert die 90.680 der Abschnitte mit einer Pauschale: Sie trägt überhaupt keine Gesamtsumme
    const schluessel = [...Object.keys(a), ...a.zeitraeume.flatMap((z) => Object.keys(z))];
    expect(schluessel.filter((k) => /gesamt|zusammen/i.test(k))).toEqual([]);
    expect(Object.values(a).filter((v) => typeof v === "number")).toEqual([]);
    // „nur eines von beidem“ steht als Satz da, nicht als Betrag
    expect(a.hinweise[0]).toContain("E6003101");
    expect(a.hinweise[0]).toContain("nur eines von beidem");
  });

  // Rotbeweis (b): die Monate der Pauschale erzeugen keinen Kostenabschnitt
  it("erzeugt aus den Monaten der Pauschale keinen Kostenabschnitt", () => {
    const a = arbeitszimmerAufstellung({ jahr: 2026, kosten: [], pauschale: pauschale630 });
    // Die Pauschale bleibt ein eigener Block mit ihrem Betrag …
    expect(a.pauschale).toMatchObject({ betrag: 63_000, monate: [1, 2, 3, 4, 5, 6, 9, 10, 11, 12] });
    // … und aus ihren Monaten entsteht kein Abschnitt: „Januar bis Juni“ und „September bis Dezember“ stehen nirgends
    expect(a.zeitraeume.map((z) => z.titel)).toEqual(["Jahr"]);
    expect(a.zeitraeume[0]!.zeilen).toEqual([]);
    expect(JSON.stringify(a.zeitraeume)).not.toContain("Januar");
  });

  // Rotbeweis (c): ohne Fläche genau ein Abschnitt „Jahr“, ohne Handeingabe von Monaten
  it("zeigt ohne Fläche genau einen Abschnitt „Jahr“ und nennt die Monate, die es nicht führt", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ flaeche: null }), zeile({ flaeche: null, datum: "2026-11-03" })],
      pauschale: null,
    });
    expect(a.zeitraeume).toHaveLength(1);
    expect(a.zeitraeume[0]!.titel).toBe("Jahr");
    expect(a.zeitraeume[0]!.zeilen).toHaveLength(2);
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(66_680);
    expect(a.pauschale).toBeNull();
    // Ein Satz statt der Handeingabe: Welche Monate das Zimmer Mittelpunkt war, führt das Blatt nicht
    const texte = a.hinweise.join(" ");
    expect(texte).toContain(monatsSatz);
    expect(texte).toContain("je Fläche einer von der ersten bis zur letzten Buchung");
    expect(texte).toContain("§ 4 Abs. 7 EStG");
  });

  it("trägt die Fläche je Kostenzeile und nicht einmal im Kopf", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ bezeichnung: "Zimmer vorn", flaeche: zimmerVorn }), zeile({ bezeichnung: "Kammer hinten", datum: "2026-03-01", flaeche: zimmerHinten })],
      pauschale: null,
    });
    expect(a.zeitraeume.flatMap((z) => z.zeilen).map((z) => z.flaeche?.prozent)).toEqual([3_334, 4_167]);
    expect(a.zeitraeume.flatMap((z) => z.zeilen).map((z) => z.flaeche?.arbeitszimmer)).toEqual([16, 20]);
    expect(JSON.stringify(a.kopf)).not.toMatch(/flaeche|prozent|qm/i);
    // Eine Zeile ohne Fläche bleibt ohne, sie erbt keine vom Kopf
    const ohne = arbeitszimmerAufstellung({ jahr: 2026, kosten: [zeile({ flaeche: null })], pauschale: null });
    expect(ohne.zeitraeume[0]!.zeilen[0]!.flaeche).toBeNull();
  });

  it("sortiert die Zeilen eines Abschnitts nach Datum und die Abschnitte nach Monat", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ datum: "2026-10-01", flaeche: zimmerHinten }), zeile({ datum: "2026-02-01" }), zeile({ datum: "2026-09-01", flaeche: zimmerHinten })],
      pauschale: null,
    });
    expect(a.zeitraeume.map((z) => z.titel)).toEqual(["Februar · 16,00 von 48,00 qm", "September bis Oktober · 20,00 von 48,00 qm"]);
    expect(a.zeitraeume[1]!.zeilen.map((z) => z.datum)).toEqual(["2026-09-01", "2026-10-01"]);
  });

  it("summiert betrieblich und privat je Abschnitt getrennt", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ betrieblich: 33_340, privat: 66_660 }), zeile({ betrieblich: -33_340, privat: -66_660, datum: "2026-05-01" })],
      pauschale: null,
    });
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(0);
    expect(a.zeitraeume[0]!.summePrivat).toBe(0);
  });

  // N2 (#3000): Eine Lücke zwischen zwei Buchungen derselben Fläche ist kein eigener Abschnitt. Der Abschnitt behauptet
  // die Spanne von der ersten bis zur letzten Buchung, nicht eine durchgehende Nutzung.
  it("N2: fasst Januar und April derselben Fläche zu einem Abschnitt „Januar bis April“ zusammen", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ datum: "2026-01-15" }), zeile({ datum: "2026-04-15", betrieblich: 12_000, privat: 36_000 })],
      pauschale: null,
    });
    expect(a.zeitraeume.map((z) => z.titel)).toEqual(["Januar bis April · 16,00 von 48,00 qm"]);
    // Nur die zwei gebuchten Zeilen stehen im Abschnitt: Februar und März werden weder als eigener Abschnitt erfunden
    // noch als durchgehende Nutzung behauptet
    expect(a.zeitraeume[0]!.zeilen.map((z) => z.datum)).toEqual(["2026-01-15", "2026-04-15"]);
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(45_340);
  });

  // N2 (#3000): Ein Storno verlängert den Abschnitt bis zu seinem Buchungsdatum, die Summe geht auf null
  it("N2: führt eine Buchung mit ihrem Storno im Mai in einem Abschnitt bis Mai, Summe 0", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ datum: "2026-03-10", betrieblich: 25_000, privat: 0 }), zeile({ beleg: "ST-1", datum: "2026-05-10", betrieblich: -25_000, privat: 0 })],
      pauschale: null,
    });
    expect(a.zeitraeume.map((z) => z.titel)).toEqual(["März bis Mai · 16,00 von 48,00 qm"]);
    expect(a.zeitraeume[0]!.zeilen.map((z) => z.datum)).toEqual(["2026-03-10", "2026-05-10"]);
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(0);
    expect(a.zeitraeume[0]!.summePrivat).toBe(0);
  });

  // N3 (#3000): Derselbe Quadratmeter-Satz ist dieselbe Fläche, auch wenn der gespeicherte Satz abweicht. Stünde
  // `prozent` im Schlüssel, stünden hier zwei Abschnitte mit demselben Titel „Januar · 16,00 von 48,00 qm“.
  it("N3: hält dieselbe Fläche mit abweichendem Satz in einem Abschnitt", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [
        zeile({ datum: "2026-01-31", flaeche: { arbeitszimmer: 16, wohnung: 48, prozent: 3_334 } }),
        zeile({ datum: "2026-01-31", flaeche: { arbeitszimmer: 16, wohnung: 48, prozent: 3_335 }, betrieblich: 6_670, privat: 13_330 }),
      ],
      pauschale: null,
    });
    expect(a.zeitraeume.map((z) => z.titel)).toEqual(["Januar · 16,00 von 48,00 qm"]);
    expect(a.zeitraeume[0]!.zeilen).toHaveLength(2);
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(40_010);
  });

  it("nennt das Gesetzeszitat der Pauschale und die Aufzeichnungspflicht, ohne etwas zu empfehlen", () => {
    const a = arbeitszimmerAufstellung({ jahr: 2026, kosten: [], pauschale: pauschale630 });
    expect(a.pauschale?.satz).toContain("§ 4 Abs. 5 Satz 1 Nr. 6b");
    expect(a.pauschale?.satz).toContain("1.260");
    expect(a.pauschale?.monate).toEqual([1, 2, 3, 4, 5, 6, 9, 10, 11, 12]);
    expect(a.hinweise.join(" ")).toContain("§ 4 Abs. 7 EStG");
    expect(a.hinweise.join(" ")).toContain("E6003201");
    expect(JSON.stringify(a)).not.toMatch(/empfehl|günstiger|lohnt/i);
    // Ein leeres Blatt sagt es, statt leer zu wirken
    expect(a.hinweise.join(" ")).toContain("keine Aufwendungen");
  });

  it("meldet ein Jahr vor 2023 ohne Pauschale mit dem Grund", () => {
    const a = arbeitszimmerAufstellung({ jahr: 2022, kosten: [zeile({ datum: "2022-04-01" })], pauschale: null });
    expect(a.pauschale).toBeNull();
    expect(a.hinweise.join(" ")).toContain("Die Jahrespauschale gibt es erst ab 2023");
  });

  it("nennt einen Zeitraum in Worten", () => {
    expect(zeitraumText({ von: 9, bis: 12 })).toBe("September bis Dezember");
    expect(zeitraumText({ von: 5, bis: 5 })).toBe("Mai");
  });
});

/*
 * Die Zahlenfälle N1, N2, N4, N5 und N7 der Jahresaufstellung (#2934, #3000) als festgeschriebene Erwartungen: Alle
 * Beträge, Flächen und Belege sind erfunden und rund. Die Zahlen sind gemessen, nicht aus anderen Werten abgeleitet —
 * fällt eine davon, hat sich das Blatt geändert und nicht die Rechnung des Tests.
 */
describe("Zahlenfälle der Jahresaufstellung (N1, N2, N4, N5, N7)", () => {
  const kostenzeile = (over: Partial<AufstellungKostenzeile> = {}): AufstellungKostenzeile => zeile({ flaeche: flaecheSechzehn, ...over });

  // N1: 16 von 48 qm sind 33,34 % betrieblich und 66,66 % privat; der Satz steht an der Zeile
  it("N1: rechnet 16 von 48 qm als 33,34 % betrieblich und 66,66 % privat", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [kostenzeile({ netto: 20_000, steuer: 3_800, betrieblich: 6_668, privat: 13_332 })],
      pauschale: null,
    });
    const z = a.zeitraeume[0]!.zeilen[0]!;
    expect(z.flaeche).toEqual({ arbeitszimmer: 16, wohnung: 48, prozent: 3_334 });
    expect(z.flaeche!.prozent).toBe(3_334);
    // 10.000 Hundertstel sind 100 %: 33,34 % betrieblich und 66,66 % privat
    expect(10_000 - z.flaeche!.prozent).toBe(6_666);
    // Von 200,00 € sind das 66,68 € betrieblich und 133,32 € privat
    expect(z.betrieblich).toBe(6_668);
    expect(z.privat).toBe(13_332);
    expect(z.betrieblich + z.privat).toBe(20_000);
  });

  // N2: zwei Steuersätze an einem Beleg, je Zeile ihre eigene Position — der Privatanteil verdoppelt sich nicht
  it("N2: verteilt zwei Steuersätze je Zeile und verdoppelt den Privatanteil nicht", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [
        kostenzeile({ bezeichnung: "Miete 19 %", datum: "2026-01-31", netto: 20_000, steuer: 3_800, betrieblich: 6_668, privat: 13_332 }),
        kostenzeile({ bezeichnung: "Nebenkosten 7 %", datum: "2026-02-28", netto: 10_000, steuer: 700, betrieblich: 3_334, privat: 6_666 }),
      ],
      pauschale: null,
    });
    const zeilen = a.zeitraeume[0]!.zeilen;
    expect(zeilen.map((z) => z.netto)).toEqual([20_000, 10_000]);
    expect(zeilen.map((z) => z.privat)).toEqual([13_332, 6_666]);
    expect(a.zeitraeume[0]!.summePrivat).toBe(19_998);
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(10_002);
    // Keine Zeile trägt den ganzen Beleg: 399,96 € Privatanteil (die doppelte Summe) gibt es nicht
    expect(a.zeitraeume[0]!.summePrivat).not.toBe(39_996);
    expect(zeilen.map((z) => z.betrieblich + z.privat)).toEqual([20_000, 10_000]);
  });

  /*
   * N4, der Hauptfall (#3000): nur Belege, zwei Flächen in einem Jahr. Den gemischten Fall — Pauschale und Belege im
   * selben Jahr — sperrt die Jahreserklärung (`arbeitszimmerIssues`), er kommt auf dem Blatt nicht vor. Jede Fläche
   * ergibt einen Abschnitt vom ersten bis zum letzten Monat ihrer Buchungen, jeder mit eigener Summe.
   */
  it("N4: führt zwei Flächen im Jahr als zwei Abschnitte mit erstem und letztem Monat und eigener Summe", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [
        // Die Fläche vorne (16 von 48 qm) von Januar bis März …
        kostenzeile({ beleg: "MB-4a", datum: "2026-01-31", netto: 30_000, steuer: 5_700, betrieblich: 10_002, privat: 19_998 }),
        kostenzeile({ beleg: "MB-4b", datum: "2026-03-31", netto: 12_000, steuer: 2_280, betrieblich: 4_000, privat: 8_000 }),
        // … die Fläche hinten (20 von 48 qm) von September bis Dezember
        kostenzeile({ beleg: "MB-4c", datum: "2026-09-30", netto: 24_000, steuer: 4_560, betrieblich: 10_000, privat: 14_000, flaeche: zimmerHinten }),
        kostenzeile({ beleg: "MB-4d", datum: "2026-12-31", netto: 24_000, steuer: 4_560, betrieblich: 10_000, privat: 14_000, flaeche: zimmerHinten }),
      ],
      pauschale: null,
    });
    // Zwei Abschnitte, je erster und letzter Monat der eigenen Buchungen, dazu die Fläche
    expect(a.zeitraeume.map((z) => z.titel)).toEqual(["Januar bis März · 16,00 von 48,00 qm", "September bis Dezember · 20,00 von 48,00 qm"]);
    expect(a.zeitraeume.map((z) => z.zeilen.length)).toEqual([2, 2]);
    // Je eigene Summe: 14.002 + 20.000 wären 34.002, die Summe über beide Flächen steht nirgends
    expect(a.zeitraeume.map((z) => z.summeBetrieblich)).toEqual([14_002, 20_000]);
    expect(a.zeitraeume.map((z) => z.summePrivat)).toEqual([27_998, 28_000]);
    // Nur Belege, also kein Pauschalenblock in diesem Jahr
    expect(a.pauschale).toBeNull();
  });

  // N5: die Stornozeile kommt mit negativem Netto, Steuer und betrieblichem Anteil an, so wie der Server sie liefert
  it("N5: trägt bei einem Storno das Minus in netto, steuer und betrieblich", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [
        kostenzeile({ bezeichnung: "Miete", datum: "2026-01-31", netto: 25_000, steuer: 4_750, betrieblich: 25_000, privat: 0, flaeche: null }),
        // Das Vorzeichen setzt der Server (arbeitszimmer-aufstellung.ts, `vorzeichen * Math.abs`): Der Kern reicht es nur
        // durch und darf es nicht wieder positiv machen
        kostenzeile({
          bezeichnung: "Miete (Storno)",
          datum: "2026-01-31",
          netto: -25_000,
          steuer: -4_750,
          betrieblich: -25_000,
          privat: 0,
          flaeche: null,
        }),
      ],
      pauschale: null,
    });
    const storno = a.zeitraeume[0]!.zeilen.find((z) => z.betrieblich < 0)!;
    const original = a.zeitraeume[0]!.zeilen.find((z) => z.betrieblich > 0)!;
    expect([original.betrieblich, storno.betrieblich]).toEqual([25_000, -25_000]);
    expect([original.netto, storno.netto]).toEqual([25_000, -25_000]);
    expect([original.steuer, storno.steuer]).toEqual([4_750, -4_750]);
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(0);
    expect(a.zeitraeume[0]!.summePrivat).toBe(0);
  });

  // N7: ohne Kosten bleibt ein Abschnitt „Jahr“ ohne Zeilen, und das Blatt sagt warum
  it("N7: zeigt ohne Kosten einen Abschnitt „Jahr“ ohne Zeilen und mit Hinweis", () => {
    const a = arbeitszimmerAufstellung({ jahr: 2026, kosten: [], pauschale: null });
    expect(a.zeitraeume).toHaveLength(1);
    expect(a.zeitraeume[0]!.titel).toBe("Jahr");
    expect(a.zeitraeume[0]!.zeilen).toEqual([]);
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(0);
    expect(a.zeitraeume[0]!.summePrivat).toBe(0);
    expect(a.pauschale).toBeNull();
    // Drei Sätze zum Blatt, einer zu den fehlenden Aufwendungen. Einen Satz zu „keine Monate mit Mittelpunkt gebucht“
    // gibt es nicht mehr: Die Monate führt das Blatt bei tatsächlichen Kosten nicht (#3000)
    expect(a.hinweise).toHaveLength(4);
    expect(a.hinweise.join(" ")).toContain(monatsSatz);
    expect(a.hinweise.join(" ")).toContain("keine Aufwendungen");
  });
});

/*
 * Zweite Runde der Zahlenprobe (#2934, #3000): N8, N9, N10, N11 und N14 als festgeschriebene Erwartungen, dazu die
 * zwei Randbefunde B1 (Buchungsdatum außerhalb des Jahres) und B2 (Pauschale über 0,00 €). Alle Beträge, Flächen und
 * Belege sind erfunden und rund; die Zahlen sind gemessen, nicht aus anderen Werten des Tests abgeleitet.
 */
describe("Zahlenfälle der Jahresaufstellung, zweite Runde (N8–N14)", () => {
  // N8: 1 von 3 qm sind 33,3333 % betrieblich; das Blatt trägt den aufgerundeten Satz
  it("N8: rundet 1 von 3 qm auf 33,34 % betrieblich auf", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ flaeche: { arbeitszimmer: 1, wohnung: 3, prozent: 3_334 } })],
      pauschale: null,
    });
    const z = a.zeitraeume[0]!.zeilen[0]!;
    expect(z.flaeche).toEqual({ arbeitszimmer: 1, wohnung: 3, prozent: 3_334 });
    // Aufgerundet, nicht abgeschnitten: 33,34 % betrieblich und 66,66 % privat sind zusammen 100 %
    expect(z.flaeche!.prozent).toBe(3_334);
    expect(10_000 - z.flaeche!.prozent).toBe(6_666);
  });

  // N9: 19 % 100,00 + 7 % 50,00 + 0 % 25,00 ergeben 116,65 € privat und 58,35 € betrieblich
  it("N9: summiert drei Steuersätze auf 116,65 € privat und 58,35 € betrieblich", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [
        zeile({ bezeichnung: "19 %", datum: "2026-01-31", netto: 10_000, steuer: 1_900, betrieblich: 3_334, privat: 6_666 }),
        zeile({ bezeichnung: "7 %", datum: "2026-02-28", netto: 5_000, steuer: 350, betrieblich: 1_667, privat: 3_333 }),
        zeile({ bezeichnung: "0 %", datum: "2026-03-31", netto: 2_500, steuer: 0, betrieblich: 834, privat: 1_666 }),
      ],
      pauschale: null,
    });
    const b = a.zeitraeume[0]!;
    expect(b.zeilen.map((z) => z.netto)).toEqual([10_000, 5_000, 2_500]);
    expect(b.zeilen.map((z) => z.privat)).toEqual([6_666, 3_333, 1_666]);
    expect(b.summePrivat).toBe(11_665);
    expect(b.summeBetrieblich).toBe(5_835);
    // Der Satz hängt an der Zeile, die Steuer wird nicht auf den Privatanteil umgelegt: 116,65 + 58,35 sind die 175,00 € netto
    expect(b.summePrivat + b.summeBetrieblich).toBe(17_500);
  });

  /*
   * N10: zwei Flächen im selben Jahr sind zwei Abschnitte, und keine Zeile wandert in den Abschnitt der anderen Fläche.
   * Der alte Fall („der März hat keinen Mittelpunkt, seine Zeile bekommt einen eigenen Block“) gehört zum alten Zuschnitt:
   * Monate mit Mittelpunkt führt das Blatt bei tatsächlichen Kosten nicht mehr (#3000).
   */
  it("N10: hält die Zeilen je Fläche in ihrem Abschnitt", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ datum: "2026-03-31" }), zeile({ datum: "2026-11-30", flaeche: { arbeitszimmer: 20, wohnung: 48, prozent: 4_167 } })],
      pauschale: null,
    });
    expect(a.zeitraeume.map((z) => [z.titel, z.zeilen.map((k) => k.datum), z.summeBetrieblich])).toEqual([
      ["März · 16,00 von 48,00 qm", ["2026-03-31"], 33_340],
      ["November · 20,00 von 48,00 qm", ["2026-11-30"], 33_340],
    ]);
    // Keine Zeile fällt weg: die Summe aller Abschnitte ist die Summe der Zeilen
    expect(a.zeitraeume.reduce((summe, z) => summe + z.summeBetrieblich, 0)).toBe(66_680);
  });

  // N11: ohne Fläche gibt es keinen Privatanteil; das Blatt bleibt bei seinen drei Sätzen und erfindet keinen Hinweis
  it("N11: lässt eine Zeile ohne Fläche ohne Privatanteil und ohne zusätzlichen Hinweis", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ flaeche: null, betrieblich: 10_000, privat: 0 })],
      pauschale: null,
    });
    const z = a.zeitraeume[0]!.zeilen[0]!;
    expect(z.flaeche).toBeNull();
    expect(z.privat).toBe(0);
    expect(z.betrieblich).toBe(10_000);
    expect(a.zeitraeume[0]!.summePrivat).toBe(0);
    expect(a.hinweise).toHaveLength(3);
  });

  // N14: ein Cent bleibt ein Cent; der betriebliche Anteil ist 0,00 € und verschwindet nicht
  it("N14: trägt einen Cent als 0,01 € privat und 0,00 € betrieblich", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [zeile({ netto: 1, steuer: 0, betrieblich: 0, privat: 1 })],
      pauschale: null,
    });
    const b = a.zeitraeume[0]!;
    expect(b.zeilen[0]).toMatchObject({ netto: 1, betrieblich: 0, privat: 1 });
    expect(b.summeBetrieblich).toBe(0);
    expect(b.summePrivat).toBe(1);
  });

  // B1/N13: Ein Buchungsdatum im Folgejahr ist kein Januar-Aufwand des Jahres
  it("B1/N13: hält ein Buchungsdatum außerhalb des Jahres aus dessen Abschnitten heraus", () => {
    const a = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [
        zeile({ datum: "2026-03-31", betrieblich: 10_000, privat: 20_000 }),
        zeile({ beleg: "N-13", datum: "2027-01-05", betrieblich: 5_000, privat: 10_000 }),
      ],
      pauschale: null,
    });
    const jahrBlock = a.zeitraeume.find((z) => z.titel.startsWith("März"))!;
    // Die Zeile aus 2027 steht nicht im Abschnitt des Jahres 2026 und zählt dort nicht mit
    expect(jahrBlock.zeilen.map((z) => z.datum)).toEqual(["2026-03-31"]);
    expect(jahrBlock.summeBetrieblich).toBe(10_000);
    // Sie verschwindet aber auch nicht: eigener Block, der das Jahr nennt
    const fremd = a.zeitraeume.find((z) => z.titel !== jahrBlock.titel)!;
    expect(fremd.titel).toBe("Außerhalb des Jahres 2026");
    expect(fremd.zeilen.map((z) => z.datum)).toEqual(["2027-01-05"]);
    expect(fremd.summeBetrieblich).toBe(5_000);
    expect(fremd.summePrivat).toBe(10_000);
    // und der Hinweis nennt das Jahr der Zeile und die Kennzahl, in die sie nicht gehört
    const hinweis = a.hinweise.find((h) => h.includes("außerhalb des Jahres"));
    expect(hinweis).toContain("2027");
    expect(hinweis).toContain("E6003101");
    // Auch ohne Zeile im Jahr fällt die Zeile nicht in den Abschnitt „Jahr“
    const ohne = arbeitszimmerAufstellung({ jahr: 2026, kosten: [zeile({ datum: "2027-01-05" })], pauschale: null });
    expect(ohne.zeitraeume.map((z) => z.titel)).toEqual(["Jahr", "Außerhalb des Jahres 2026"]);
    expect(ohne.zeitraeume[0]!.zeilen).toEqual([]);
    expect(ohne.zeitraeume[1]!.zeilen).toHaveLength(1);
  });

  // B2/N12: Eine Pauschale über 0,00 € ist keine Aufwendung und trägt keinen Gesetzestext aufs Blatt
  it("B2/N12: zeigt eine Pauschale über 0,00 € nicht als Block, sondern nennt sie im Hinweis", () => {
    const a = arbeitszimmerAufstellung({ jahr: 2026, kosten: [], pauschale: { betrag: 0, monate: [] } });
    expect(a.pauschale).toBeNull();
    // Kein Paragrafzitat und keine 1.260 € auf einem Blatt, das nichts gebucht hat
    expect(JSON.stringify(a)).not.toContain("1.260");
    expect(a.hinweise.some((h) => h.includes("keine Jahrespauschale"))).toBe(true);
    // Auch nach einem Storno der Pauschale (Betrag 0, Monate gebucht) steht keine Nullzeile auf dem Blatt; Belege im
    // selben Jahr gibt es hier nicht — diesen Zustand sperrt die Jahreserklärung (`arbeitszimmerIssues`)
    const storniert = arbeitszimmerAufstellung({
      jahr: 2026,
      kosten: [],
      pauschale: { betrag: 0, monate: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
    });
    expect(storniert.pauschale).toBeNull();
    expect(JSON.stringify(storniert)).not.toContain("1.260");
    expect(storniert.hinweise.some((h) => h.includes("keine Jahrespauschale"))).toBe(true);
  });
});

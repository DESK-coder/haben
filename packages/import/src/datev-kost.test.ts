import { ACCOUNTS, documentSplitPosting, invoicePosting, type Kontenrahmen, totalsFromTaxes } from "@haben/core";
import { describe, expect, it } from "vitest";
import { type DatevBookingRow, type DatevExportEntry, type DatevExportLine, splitEntry } from "./datev-export.ts";

/*
 * Ein DATEV-Satz gibt Konto und Gegenkonto dieselbe KOST1 und KOST2. Der Stapel muss trotzdem je Erfolgskonto und
 * Kostenstelle dasselbe ergeben wie das Journal, auch wenn nur eine Seite eine Kennung trägt.
 */

const RAHMEN = ["SKR03", "SKR04"] as const;
const DIMENSIONEN = ["kost1", "kost2"] as const;
type Dimension = (typeof DIMENSIONEN)[number];
const FAELLE = RAHMEN.flatMap((kr) => DIMENSIONEN.map((dimension) => ({ kr, dimension })));

const KONTEN = {
  SKR03: { gebuehr: "4970", werbung: "4600", ware: "3200", gwg: "0480", afaGwg: "4855" },
  SKR04: { gebuehr: "6855", werbung: "6600", ware: "5200", gwg: "0670", afaGwg: "6260" },
} as const;

const soll = (account: string, betrag: number, kost: Partial<DatevExportLine> = {}): DatevExportLine => ({ account, debit: betrag, credit: 0, ...kost });
const haben = (account: string, betrag: number, kost: Partial<DatevExportLine> = {}): DatevExportLine => ({ account, debit: 0, credit: betrag, ...kost });
const buchung = (lines: DatevExportLine[], mehr: Partial<DatevExportEntry> = {}): DatevExportEntry => ({
  date: "2026-09-10",
  description: "Rechnungskorrektur",
  voucher: "2026-002",
  locked: true,
  lines,
  ...mehr,
});
const gegenbuchung = (entry: DatevExportEntry): DatevExportEntry => ({
  ...entry,
  reversesId: "ursprung",
  lines: entry.lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
});

/** Die Bestandskonten dieser Tests: Welche Kostenstelle dort steht, zählt keine Auswertung */
const bestandskonten = (kr: Kontenrahmen): string[] => {
  const { forderungen, verbindlichkeiten, bank, ust, verrechnung } = ACCOUNTS[kr];
  return [forderungen, verbindlichkeiten, bank, ust[1900], ust[700], verrechnung];
};

/** Soll minus Haben je Konto und Kennung, ohne Bestandskonten und Nullen */
function jeKostenstelle(kr: Kontenrahmen, zeilen: { account: string; code: string | null | undefined; betrag: number }[]) {
  const summen = new Map<string, number>();
  for (const { account, code, betrag } of zeilen) {
    if (bestandskonten(kr).includes(account)) continue;
    const key = `${account} ${code || "ohne"}`;
    summen.set(key, (summen.get(key) ?? 0) + betrag);
  }
  return Object.fromEntries([...summen].filter(([, betrag]) => betrag !== 0).sort());
}

const imJournal = (kr: Kontenrahmen, dimension: Dimension, entries: DatevExportEntry[]) =>
  jeKostenstelle(
    kr,
    entries.flatMap((e) => e.lines.map((l) => ({ account: l.account, code: l[dimension], betrag: l.debit - l.credit }))),
  );

/** So liest DATEV den Stapel: Die Kennung des Satzes gilt für Konto und Gegenkonto */
const imStapel = (kr: Kontenrahmen, dimension: Dimension, entries: DatevExportEntry[]) =>
  jeKostenstelle(
    kr,
    entries
      .flatMap((e) => splitEntry(e, kr))
      .flatMap((r) => {
        const betrag = r.side === "S" ? r.amount : -r.amount;
        return [
          { account: r.account, code: r[dimension], betrag },
          { account: r.contraAccount, code: r[dimension], betrag: -betrag },
        ];
      }),
  );

const kurz = (r: DatevBookingRow) => [r.account, r.contraAccount, r.amount, r.kost1, r.buKey];

/** 1.000,00 € zu 19 % bei `PV`; die Korrektur nimmt sie dort weg und stellt 900,00 € ohne Kostenstelle ein */
function umgehaengt(kr: Kontenrahmen, dimension: Dimension) {
  const { forderungen, ust, erloese } = ACCOUNTS[kr];
  const pv = { [dimension]: "PV" };
  return {
    rechnung: buchung([soll(forderungen, 119_000), haben(erloese[1900], 100_000, pv), haben(ust[1900], 19_000)]),
    korrektur: buchung([haben(forderungen, 11_900), soll(erloese[1900], 100_000, pv), haben(erloese[1900], 90_000), soll(ust[1900], 1_900)]),
  };
}

describe("Kostenstelle nur auf einer Seite eines DATEV-Satzes", () => {
  it.each(FAELLE)("Korrektur hängt Erlös von einer Kostenstelle auf keine um, $kr $dimension", ({ kr, dimension }) => {
    const { rechnung, korrektur } = umgehaengt(kr, dimension);
    const erloes = ACCOUNTS[kr].erloese[1900];
    expect(imStapel(kr, dimension, [rechnung, korrektur])).toEqual({ [`${erloes} ohne`]: -90_000 });
    expect(imStapel(kr, dimension, [korrektur])).toEqual(imJournal(kr, dimension, [korrektur]));
  });

  it.each(FAELLE)("Korrektur trägt die Kostenstelle nach, $kr $dimension", ({ kr, dimension }) => {
    const { forderungen, ust, erloese } = ACCOUNTS[kr];
    const korrektur = buchung([
      haben(forderungen, 11_900),
      soll(erloese[1900], 100_000),
      haben(erloese[1900], 90_000, { [dimension]: "PV" }),
      soll(ust[1900], 1_900),
    ]);
    expect(imStapel(kr, dimension, [korrektur])).toEqual({ [`${erloese[1900]} PV`]: -90_000, [`${erloese[1900]} ohne`]: 100_000 });
  });

  it.each(FAELLE)("nach dem Storno bleibt bei keiner Kostenstelle etwas stehen, $kr $dimension", ({ kr, dimension }) => {
    const { rechnung, korrektur } = umgehaengt(kr, dimension);
    expect(imStapel(kr, dimension, [rechnung, korrektur, gegenbuchung(rechnung), gegenbuchung(korrektur)])).toEqual({});
  });

  it.each(FAELLE)("die Gegenbuchung ergibt dieselben Sätze mit vertauschten Seiten, $kr $dimension", ({ kr, dimension }) => {
    const { korrektur } = umgehaengt(kr, dimension);
    const saetze = (entry: DatevExportEntry, tauschen: boolean) =>
      splitEntry(entry, kr)
        .map((r) => [tauschen ? r.contraAccount : r.account, tauschen ? r.account : r.contraAccount, r.amount, r.kost1, r.kost2, r.buKey].join("|"))
        .sort();
    expect(saetze(gegenbuchung(korrektur), true)).toEqual(saetze(korrektur, false));
    expect(splitEntry(gegenbuchung(korrektur), kr).every((r) => r.generalReversal)).toBe(true);
  });

  it.each([
    ["SKR03", "1590"],
    ["SKR04", "1370"],
  ] as const)("nur der Teil zwischen zwei Erfolgskonten läuft über das Verrechnungskonto (%s %s)", (kr, verrechnung) => {
    const { forderungen, ust, erloese } = ACCOUNTS[kr];
    const erloes = erloese[1900];
    expect(splitEntry(umgehaengt(kr, "kost1").korrektur, kr).map(kurz)).toEqual([
      [erloes, verrechnung, 90_000, "PV", "40"],
      [verrechnung, erloes, 90_000, null, "40"],
      [erloes, forderungen, 10_000, "PV", "40"],
      [ust[1900], forderungen, 1_900, null, ""],
    ]);
  });

  /** 595,00 € zu 19 % ohne Kostenstelle, −85,60 € zu 7 % für Werbung auf `PV`, ohne Vorsteuerabzug */
  const belegMitGutschrift = (kr: Kontenrahmen, dimension: Dimension, category: "wareneinkauf" | "hardware") => {
    const saetze = [
      { rate: 1900, base: 50_000, tax: 9_500 },
      { rate: 700, base: -8_000, tax: -560 },
    ];
    const positionen = [
      { category, taxRate: 1900, net: 50_000, tax: 9_500 },
      { category: "werbung" as const, taxRate: 700, net: -8_000, tax: -560, [dimension]: "PV" },
    ];
    return buchung(documentSplitPosting(totalsFromTaxes(saetze), positionen, kr, "einzelunternehmen", "bank", false));
  };

  it.each(FAELLE)("Eingangsbeleg mit einer Gutschriftposition auf eigener Kostenstelle, ohne Vorsteuer, $kr $dimension", ({ kr, dimension }) => {
    const { ware, werbung } = KONTEN[kr];
    const beleg = belegMitGutschrift(kr, dimension, "wareneinkauf");
    expect(imStapel(kr, dimension, [beleg])).toEqual({ [`${ware} ohne`]: 59_500, [`${werbung} PV`]: -8_560 });
    expect(imStapel(kr, dimension, [beleg, gegenbuchung(beleg)])).toEqual({});
  });

  it.each(FAELLE)("„Hardware“ zählt je Kostenstelle als Aufwand, obwohl das GWG-Konto ein Bestandskonto ist, $kr $dimension", ({ kr, dimension }) => {
    const { gwg, werbung } = KONTEN[kr];
    const beleg = belegMitGutschrift(kr, dimension, "hardware");
    expect(imStapel(kr, dimension, [beleg])).toEqual({ [`${gwg} ohne`]: 59_500, [`${werbung} PV`]: -8_560 });
    expect(imStapel(kr, dimension, [beleg, gegenbuchung(beleg)])).toEqual({});
  });

  it.each(RAHMEN)("Abschreibung eines GWG mit Kostenstelle bleibt ein Satz (%s)", (kr) => {
    const { gwg, afaGwg } = KONTEN[kr];
    const afa = buchung([soll(afaGwg, 50_000, { kost1: "PV" }), haben(gwg, 50_000)], { anlage: true });
    expect(splitEntry(afa, kr).map(kurz)).toEqual([[afaGwg, gwg, 50_000, "PV", ""]]);
  });

  it.each(FAELLE)("Rechnung ohne Umsatzsteuer mit einer Minusposition ohne Kostenstelle, $kr $dimension", ({ kr, dimension }) => {
    const totals = totalsFromTaxes([{ rate: 0, base: 90_000, tax: 0 }]);
    const positionen = [
      { taxRate: 0, net: 100_000, [dimension]: "PV" },
      { taxRate: 0, net: -10_000 },
    ];
    const rechnung = buchung(invoicePosting(totals, kr, "ist", "kleinunternehmer", false, positionen));
    const erloes = ACCOUNTS[kr].erloeseSonder.kleinunternehmer;
    expect(imStapel(kr, dimension, [rechnung])).toEqual({ [`${erloes} PV`]: -100_000, [`${erloes} ohne`]: 10_000 });
    expect(imStapel(kr, dimension, [rechnung, gegenbuchung(rechnung)])).toEqual({});
  });

  it.each(FAELLE)("Rechnung mit Umsatzsteuer und großer Minusposition ohne Kostenstelle, $kr $dimension", ({ kr, dimension }) => {
    const totals = totalsFromTaxes([{ rate: 1900, base: 40_000, tax: 7_600 }]);
    const positionen = [
      { taxRate: 1900, net: 100_000, [dimension]: "PV" },
      { taxRate: 1900, net: -60_000 },
    ];
    const rechnung = buchung(invoicePosting(totals, kr, "soll", "regulaer", false, positionen));
    const erloes = ACCOUNTS[kr].erloese[1900];
    expect(imStapel(kr, dimension, [rechnung])).toEqual({ [`${erloes} PV`]: -100_000, [`${erloes} ohne`]: 60_000 });
  });

  it.each(FAELLE)("Schlussrechnung mit Anzahlung in einem anderen Steuersatz, $kr $dimension", ({ kr, dimension }) => {
    const totals = totalsFromTaxes([
      { rate: 700, base: 50_000, tax: 3_500 },
      { rate: 1900, base: -10_000, tax: -1_900 },
    ]);
    const positionen = [
      { taxRate: 700, net: 50_000, [dimension]: "PV" },
      { taxRate: 1900, net: -10_000, deductionOf: "anzahlung" },
    ];
    const rechnung = buchung(invoicePosting(totals, kr, "soll", "regulaer", false, positionen));
    const { erloese } = ACCOUNTS[kr];
    expect(imStapel(kr, dimension, [rechnung])).toEqual({ [`${erloese[700]} PV`]: -50_000, [`${erloese[1900]} ohne`]: 10_000 });
  });

  it.each(RAHMEN)("gleiche KOST1, aber KOST2 nur auf einer Seite (%s)", (kr) => {
    const { forderungen, erloese } = ACCOUNTS[kr];
    const korrektur = buchung([
      soll(erloese[700], 5_000, { kost1: "PV", kost2: "NORD" }),
      haben(erloese[700], 4_000, { kost1: "PV" }),
      haben(forderungen, 1_000),
    ]);
    for (const dimension of DIMENSIONEN) expect(imStapel(kr, dimension, [korrektur])).toEqual(imJournal(kr, dimension, [korrektur]));
  });

  it.each([
    ["SKR03", "8603", "1776", "1590"],
    ["SKR04", "4830", "3806", "1370"],
  ] as const)("Bruttozeile mit Steuerschlüssel: der Schlüssel bleibt beim Ertrag, auch in der Gegenbuchung (%s)", (kr, ertrag, ust, verrechnung) => {
    const { gebuehr } = KONTEN[kr];
    const { bank } = ACCOUNTS[kr];
    const zahlung = buchung([soll(bank, 11_600), soll(gebuehr, 300), haben(ertrag, 10_000, { kost1: "PV" }), haben(ust, 1_900)], { sonstigerErtrag: true });
    expect(splitEntry(zahlung, kr).map((r) => [r.side, ...kurz(r)])).toEqual([
      ["S", bank, ertrag, 11_600, "PV", "3"],
      ["S", gebuehr, verrechnung, 300, null, ""],
      ["S", verrechnung, ertrag, 300, "PV", "3"],
    ]);
    // Der Steuerschlüssel gilt dem Gegenkonto, deshalb steht der Ertrag auch im Soll dort
    expect(splitEntry(gegenbuchung(zahlung), kr).map((r) => [r.side, ...kurz(r)])).toEqual([
      ["H", bank, ertrag, 11_600, "PV", "3"],
      ["H", verrechnung, ertrag, 300, "PV", "3"],
      ["S", verrechnung, gebuehr, 300, null, ""],
    ]);
  });

  it.each(RAHMEN)("gegen Forderung, Bank und Steuer bleibt es bei einem Satz (%s)", (kr) => {
    const { forderungen, bank, ust, erloese } = ACCOUNTS[kr];
    const { ware, gebuehr } = KONTEN[kr];
    expect(splitEntry(umgehaengt(kr, "kost1").rechnung, kr).map(kurz)).toEqual([
      [forderungen, erloese[1900], 100_000, "PV", "40"],
      [forderungen, ust[1900], 19_000, null, ""],
    ]);
    expect(splitEntry(buchung([soll(ware, 500, { kost1: "PV" }), soll(gebuehr, 100), haben(bank, 600)]), kr)).toHaveLength(2);
  });

  it("zwei verschiedene Kennungen lehnt der Export weiter ab, auch wenn die andere Dimension nur auf einer Seite steht", () => {
    const zeilen = [soll("8400", 5_000, { kost1: "PV", kost2: "NORD" }), haben("8400", 4_000, { kost1: "LEHRE" }), haben("1400", 1_000)];
    expect(() => splitEntry(buchung(zeilen), "SKR03")).toThrow(/Verschiedene KOST1-Kennungen/);
  });
});

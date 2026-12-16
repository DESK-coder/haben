import { describe, expect, it } from "vitest";
import {
  allocateSplitTax,
  betraegeAusPositionen,
  documentPosting,
  einzigeKontierung,
  positionenAusSaetzen,
  restLautBeleg,
  verweisIssues,
  belegPrivat,
  roundHalfAwayFromZero,
  type InvoiceTotals,
  type PostingLine,
} from "./index.ts";

const totals = (rows: { rate: number; base: number; tax: number; vorsteuerAnteil?: number }[], reverseCharge = false): InvoiceTotals => {
  const net = rows.reduce((s, r) => s + r.base, 0);
  const tax = rows.reduce((s, r) => s + r.tax, 0);
  return { net, tax, gross: reverseCharge ? net : net + tax, taxes: rows };
};

/** Salden je Konto und Steuerschlüssel: so vergleicht der Abgleich eine Buchung mit ihren Angaben */
const salden = (lines: PostingLine[]) => {
  const result: Record<string, number> = {};
  for (const l of lines) {
    const key = `${l.account}|${l.taxCode ?? ""}`;
    result[key] = (result[key] ?? 0) + l.debit - l.credit;
  }
  return Object.fromEntries(Object.entries(result).filter(([, v]) => v !== 0));
};

describe("positionenAusSaetzen (#1975)", () => {
  it("macht aus einem Beleg ohne Privatanteil eine Position je Satz", () => {
    expect(
      positionenAusSaetzen("telefon", 0, [
        { taxRate: 1900, net: 10_000, tax: 1900 },
        { taxRate: 700, net: 500, tax: 35 },
      ]),
    ).toEqual([
      { category: "telefon", taxRate: 1900, net: 10_000, tax: 1900 },
      { category: "telefon", taxRate: 700, net: 500, tax: 35 },
    ]);
  });

  it("spaltet den Privatanteil je Satz vom Brutto ab, auch die Steuer", () => {
    // 25 % von 11,91 € brutto: privat 2,98 € (2,9775 gerundet), davon 2,50 € netto und 0,48 € Steuer, betrieblich der Rest
    const positionen = positionenAusSaetzen("telefon", 25, [{ taxRate: 1900, net: 1001, tax: 190 }]);
    expect(positionen).toEqual([
      { category: "telefon", taxRate: 1900, net: 751, tax: 142 },
      { category: "privatentnahme", taxRate: 1900, net: 250, tax: 48, parentId: 1 },
    ]);
    // Nach Netto verteilt bekäme die Entnahme 0,47 €: Mit ihrer Steuer behält sie in allocateSplitTax die 0,48 €
    const zeilen = positionen.map((p) => ({ ...p, category: p.category ?? "sonstiges" }));
    expect(allocateSplitTax(zeilen, [{ taxRate: 1900, net: 1001, tax: 190 }])[1]!.tax).toBe(48);
    const ohneSteuer = zeilen.map(({ tax: _tax, ...zeile }) => zeile);
    expect(allocateSplitTax(ohneSteuer, [{ taxRate: 1900, net: 1001, tax: 190 }])[1]!.tax).toBe(47);
  });

  it("behält bei 100 % die betriebliche Position mit 0, damit die Kategorie bleibt", () => {
    expect(positionenAusSaetzen("kfzBetrieb", 100, [{ taxRate: 1900, net: 1000, tax: 190 }])).toEqual([
      { category: "kfzBetrieb", taxRate: 1900, net: 0, tax: 0 },
      { category: "privatentnahme", taxRate: 1900, net: 1000, tax: 190, parentId: 1 },
    ]);
  });

  it("teilt bei Fremdwährung auch das Netto laut Beleg, selbst solange die Euro-Beträge ohne Kurs 0 sind", () => {
    expect(positionenAusSaetzen("software", 50, [{ taxRate: 0, net: 0, tax: 0, originalNet: 2001 }])).toEqual([
      { category: "software", taxRate: 0, net: 0, tax: 0, originalNet: 1000 },
      { category: "privatentnahme", taxRate: 0, net: 0, tax: 0, originalNet: 1001, parentId: 1 },
    ]);
  });

  it("bewahrt den nach B2 abgespaltenen Privatanteil laut Beleg bis zum Kurs (#2470)", () => {
    const positionen = positionenAusSaetzen("telefon", 40, [{ taxRate: 1900, net: 0, tax: 0, originalNet: 58, originalTax: 11 }]);
    // 40 % von 69 Cent brutto sind 28 Cent, von 11 Cent Steuer 4 Cent. Privat bleiben 24 Cent netto.
    expect(positionen.map((p) => p.originalNet)).toEqual([34, 24]);
  });

  it("lässt jede Entnahme auf die Position ihres Satzes verweisen, auch wenn ein Satz keine hat (Dauerbelege, #1975)", () => {
    const positionen = positionenAusSaetzen("telefon", 25, [
      { taxRate: 1900, net: 1000, tax: 190 },
      { taxRate: 700, net: 1, tax: 0 },
      { taxRate: 0, net: 400, tax: 0 },
    ]);
    // 7 %: 25 % von 1 ct ergeben 0, dort entfällt die Entnahme; die von 0 % zeigt trotzdem auf ihre eigene Position
    expect(positionen.map((p) => [p.category, p.taxRate, p.parentId ?? null])).toEqual([
      ["telefon", 1900, null],
      ["privatentnahme", 1900, 1],
      ["telefon", 700, null],
      ["telefon", 0, null],
      ["privatentnahme", 0, 4],
    ]);
    expect(verweisIssues(positionen)).toEqual([]);
  });

  it("setzt keinen Verweis, wenn der Altbestand selbst die Kategorie privatentnahme trägt (verweisIssues lehnte ihn ab)", () => {
    const positionen = positionenAusSaetzen("privatentnahme", 25, [{ taxRate: 1900, net: 1_000, tax: 190 }]);
    expect(positionen.map((p) => p.parentId ?? null)).toEqual([null, null]);
    expect(verweisIssues(positionen)).toEqual([]);
  });

  it("lässt eine Entnahme von 0 Cent weg und nimmt die Kategorie ohne Beträge als Position zu 19 %", () => {
    expect(positionenAusSaetzen("telefon", 1, [{ taxRate: 700, net: 20, tax: 1 }])).toEqual([{ category: "telefon", taxRate: 700, net: 20, tax: 1 }]);
    expect(positionenAusSaetzen("telefon", 0, [])).toEqual([{ category: "telefon", taxRate: 1900, net: 0, tax: 0 }]);
    expect(positionenAusSaetzen(null, 0, [])).toEqual([]);
  });
});

describe("verweisIssues (#1975)", () => {
  const telefon = { category: "telefon", taxRate: 1900 };
  const anteil = (von: number, taxRate = 1900) => ({ category: "privatentnahme", taxRate, parentId: von });

  it("lässt Positionen ohne Verweis und Anteile auf ihre Position zu, auch eine Entnahme ohne Verweis daneben", () => {
    expect(verweisIssues([telefon, anteil(1), { category: "privatentnahme", taxRate: 1900 }, { ...telefon, parentId: null }])).toEqual([]);
    expect(verweisIssues([])).toEqual([]);
  });

  it("weist einen Verweis ins Leere, auf sich selbst und auf keinen ganzen Platz ab", () => {
    expect(verweisIssues([telefon, anteil(3)])).toEqual(["Position 2: Der Privatanteil verweist auf keine andere Position dieses Belegs"]);
    expect(verweisIssues([telefon, anteil(2)])).toEqual(["Position 2: Der Privatanteil verweist auf keine andere Position dieses Belegs"]);
    expect(verweisIssues([telefon, anteil(0)])).toHaveLength(1);
    expect(verweisIssues([telefon, anteil(1.5)])).toHaveLength(1);
  });

  it("weist einen Anteil ab, der keine Entnahme ist", () => {
    expect(verweisIssues([telefon, { ...telefon, parentId: 1 }])).toEqual(["Position 2: Nur eine Privatentnahme kann zu einer anderen Position gehören"]);
  });

  it("weist einen Anteil an einer Entnahme oder an einem anderen Anteil ab", () => {
    expect(verweisIssues([{ category: "privatentnahme", taxRate: 1900 }, anteil(1)])).toEqual([
      "Position 2: Ein Privatanteil gehört zu einer Position, die selbst keine Entnahme ist",
    ]);
    expect(verweisIssues([telefon, anteil(1), anteil(2)])).toContain("Position 3: Ein Privatanteil gehört zu einer Position, die selbst keine Entnahme ist");
  });

  it("weist einen anderen Satz und einen zweiten Anteil derselben Position ab", () => {
    expect(verweisIssues([telefon, anteil(1, 700)])).toEqual(["Position 2: Ein Privatanteil hat den Steuersatz seiner Position"]);
    expect(verweisIssues([telefon, anteil(1), anteil(1)])).toEqual(["Position 1 hat mehr als einen Privatanteil"]);
  });
});

describe("einzigeKontierung", () => {
  it("findet die eine betriebliche Kontierung neben Entnahmen", () => {
    const zeilen = positionenAusSaetzen("telefon", 25, [
      { taxRate: 1900, net: 1000, tax: 190 },
      { taxRate: 700, net: 100, tax: 7 },
    ]);
    expect(einzigeKontierung(zeilen)?.category).toBe("telefon");
  });

  it("ist null bei zwei Kategorien, bei nur Entnahmen und ohne Zeilen", () => {
    const zwei = [
      { category: "telefon", taxRate: 1900, net: 1, tax: 0 },
      { category: "internet", taxRate: 1900, net: 1, tax: 0 },
    ];
    expect(einzigeKontierung(zwei)).toBeNull();
    expect(einzigeKontierung([{ category: "privatentnahme", taxRate: 1900, net: 1, tax: 0 }])).toBeNull();
    expect(einzigeKontierung([])).toBeNull();
  });

  it("unterscheidet nach dem Schlüssel, etwa dem eigenen Konto", () => {
    const zeilen = [
      { category: "software", konto: "a", taxRate: 1900, net: 1, tax: 0 },
      { category: "software", konto: "b", taxRate: 700, net: 1, tax: 0 },
    ];
    expect(einzigeKontierung(zeilen, (z) => `${z.category}|${z.konto}`)).toBeNull();
    expect(einzigeKontierung(zeilen)?.category).toBe("software");
  });
});

describe("betraegeAusPositionen", () => {
  it("summiert das Netto je Satz und rechnet die Steuer, außer sie ist laut Rechnung korrigiert", () => {
    const positionen = [
      { taxRate: 1900, net: 3360 },
      { taxRate: 1900, net: 853 },
      { taxRate: 700, net: 1000 },
    ];
    expect(betraegeAusPositionen(positionen)).toEqual([
      { taxRate: 1900, net: 4213, tax: 800 },
      { taxRate: 700, net: 1000, tax: 70 },
    ]);
    // § 14 Abs. 4 Nr. 8 UStG: maßgeblich ist der Steuerbetrag laut Rechnung je Satz
    expect(betraegeAusPositionen(positionen, [{ taxRate: 1900, tax: 801 }])[0]).toEqual({ taxRate: 1900, net: 4213, tax: 801 });
  });
});

describe("restLautBeleg (#1975)", () => {
  // Telefonrechnung: Internet 33,60 € und Telefon 8,53 € netto zu 19 %, Gesamt laut Beleg 50,13 €
  const saetze = betraegeAusPositionen([
    { taxRate: 1900, net: 3360 },
    { taxRate: 1900, net: 853 },
  ]);

  it("ist 0, wenn die Positionen das Gesamt laut Beleg ergeben", () => {
    expect(restLautBeleg(5013, saetze)).toBe(0);
  });

  it("nennt jeden Cent Abweichung, ohne Toleranz, mit Vorzeichen", () => {
    expect(restLautBeleg(5014, saetze)).toBe(1);
    expect(restLautBeleg(5012, saetze)).toBe(-1);
    // Eine Position fehlt noch: der Rest ist ihr Brutto
    expect(restLautBeleg(5013, betraegeAusPositionen([{ taxRate: 1900, net: 3360 }]))).toBe(1015);
  });

  it("ohne Gesamt laut Beleg gibt es keinen Abgleich", () => {
    expect(restLautBeleg(null, saetze)).toBeNull();
  });

  it("bei § 13b zählt nur das Netto, die selbst berechnete Steuer gehört nicht zum Gesamt", () => {
    expect(restLautBeleg(100_000, [{ net: 100_000, tax: 19_000 }], true)).toBe(0);
  });

  it("Gutschrift: negatives Gesamt gegen negative Positionen", () => {
    expect(restLautBeleg(-1190, [{ net: -1000, tax: -190 }])).toBe(0);
  });
});

/**
 * Die Regel der Steuerberatung, hier ohne bruttoAnteile nachgerechnet: der Anteil vom Brutto kaufmännisch gerundet, die
 * Steuer als gerundeter Anteil an der Steuer, das Netto der Rest
 */
const vomBrutto = (r: { rate: number; base: number; tax: number }, prozent: number) => {
  const brutto = roundHalfAwayFromZero(((r.base + r.tax) * prozent) / 100);
  const tax = roundHalfAwayFromZero((r.tax * prozent) / 100);
  return { rate: r.rate, base: brutto - tax, tax };
};

describe("documentPosting mit Entnahmezeilen statt Prozent (#1975)", () => {
  const faelle: { name: string; rows: { rate: number; base: number; tax: number; vorsteuerAnteil?: number }[]; rc?: "eu" | "drittland" | "ig_erwerb" }[] = [
    { name: "ein Satz", rows: [{ rate: 1900, base: 1001, tax: 190 }] },
    {
      name: "zwei Sätze",
      rows: [
        { rate: 1900, base: 3360, tax: 638 },
        { rate: 700, base: 853, tax: 60 },
      ],
    },
    { name: "Teilabzug § 15 Abs. 4", rows: [{ rate: 1900, base: 12_345, tax: 2346, vorsteuerAnteil: 6000 }] },
    { name: "Gutschrift", rows: [{ rate: 1900, base: -1001, tax: -190 }] },
    { name: "§ 13b", rows: [{ rate: 1900, base: 1001, tax: 190 }], rc: "eu" },
    { name: "Erwerb", rows: [{ rate: 700, base: 1001, tax: 70 }], rc: "ig_erwerb" },
  ];
  for (const fall of faelle) {
    for (const vorsteuerAbzug of [true, false]) {
      for (const prozent of [1, 25, 40, 99]) {
        it(`${fall.name}, ${prozent} %, ${vorsteuerAbzug ? "mit" : "ohne"} Vorsteuerabzug: dieselben Salden wie die Entnahme vom Brutto`, () => {
          const t = totals(fall.rows, Boolean(fall.rc));
          const amounts = fall.rows.map((r) => ({ taxRate: r.rate, net: r.base, tax: r.tax }));
          const zeilen = positionenAusSaetzen("telefon", prozent, amounts).map((p) => ({ ...p, category: p.category ?? "" }));
          const entnahme = belegPrivat(0, zeilen).entnahme;
          for (const kontenrahmen of ["SKR03", "SKR04"] as const) {
            const erwartet = documentPosting(
              t,
              "telefon",
              kontenrahmen,
              "einzelunternehmen",
              "bank",
              vorsteuerAbzug,
              undefined,
              fall.rows.map((r) => vomBrutto(r, prozent)),
              fall.rc ?? null,
            );
            const zeilen = documentPosting(t, "telefon", kontenrahmen, "einzelunternehmen", "bank", vorsteuerAbzug, undefined, entnahme, fall.rc ?? null);
            expect(salden(zeilen)).toEqual(salden(erwartet));
          }
        });
      }
    }
  }

  it("lehnt Entnahmezeilen in GmbH und UG ab wie den Prozentsatz", () => {
    const t = totals([{ rate: 1900, base: 1000, tax: 190 }]);
    expect(() => documentPosting(t, "telefon", "SKR03", "gmbh", "bank", true, undefined, [{ rate: 1900, base: 250, tax: 48 }])).toThrow(/Einzelunternehmen/);
  });
});

import {
  DEFAULT_FOOTER_COLUMNS,
  DEFAULT_OPTIONS,
  dunningAmounts,
  EINGEBAUTE_LAYOUTS,
  type EingebautesLayout,
  layoutOptionen,
  layoutPflichtangaben,
  LETTERHEAD_FONTS,
  type LetterheadOptions,
  wertErlaubt,
} from "@haben/core";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildDunningPdf } from "./dunning.ts";
import { renderInvoicePdf } from "./pdf.ts";
import { gmbhSeller, sampleBuyer, sampleDocument, sampleSeller } from "./samples.ts";
import type { Letterhead, Seller } from "./types.ts";

/*
 * Breite der Fußspalten nach ihrem Inhalt (#1649) in jedem eingebauten Layout und jeder Fassung mit Fuß unten, Rechnung und
 * Mahnung. Gemessen an der Lage der Wörter im PDF (pdftotext -bbox).
 */

interface Wort {
  text: string;
  links: number;
  rechts: number;
  oben: number;
}

function woerter(pdf: Uint8Array): Wort[] | null {
  const dir = mkdtempSync(join(tmpdir(), "haben-fuss-breiten-"));
  try {
    writeFileSync(join(dir, "beleg.pdf"), pdf);
    const html = execFileSync("pdftotext", ["-bbox", "-l", "1", join(dir, "beleg.pdf"), "-"], { encoding: "utf8" });
    return [...html.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="[\d.]+">([^<]*)</g)].map((m) => ({
      links: Number(m[1]),
      oben: Number(m[2]),
      rechts: Number(m[3]),
      text: m[4]!,
    }));
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hatPdftotext = woerter(renderInvoicePdf(sampleDocument())) !== null;

const PT = 72 / 25.4;
const LINKS = 25 * PT;
const RECHTS = 190 * PT;
const LUECKE = 6 * PT;
const IBAN = "DE89 3704 0044 0532 0130 00";

function kombinationen(layout: EingebautesLayout): Record<string, string>[] {
  let ergebnis: Record<string, string>[] = [{}];
  for (const option of layout.optionen) {
    ergebnis = ergebnis.flatMap((bisher) => {
      const erlaubt = option.werte.filter((wert) => wertErlaubt(wert, bisher));
      return erlaubt.length === 0 ? [bisher] : erlaubt.map((wert) => ({ ...bisher, [option.id]: wert.id }));
    });
  }
  return ergebnis;
}

// In der Randspalte von Elegant und Atelier stehen die Spalten untereinander, dort gibt es nichts zu verteilen
const FASSUNGEN: [string, NonNullable<Letterhead["layout"]>][] = EINGEBAUTE_LAYOUTS.flatMap((layout) =>
  kombinationen(layout)
    .map((wahl) => layoutOptionen(layout, wahl))
    .filter((optionen) => layoutPflichtangaben(layout, optionen) !== "rand")
    .map((optionen): [string, NonNullable<Letterhead["layout"]>] => [`${layout.id} ${JSON.stringify(optionen)}`, { id: layout.id, optionen }]),
);

type Setzen = (layout: Letterhead["layout"], options: LetterheadOptions, seller?: Seller) => Uint8Array;

const rechnung: Setzen = (layout, options, seller = sampleSeller) => renderInvoicePdf({ ...sampleDocument(), seller, ...(layout ? { layout } : {}), options });

const mahnung: Setzen = (layout, options, seller = sampleSeller) =>
  buildDunningPdf({
    level: 2,
    date: "2026-10-16",
    dueDate: "2026-10-26",
    seller,
    buyer: sampleBuyer,
    invoice: { number: "2026-034", issueDate: "2026-09-02", dueDate: "2026-09-16" },
    amounts: dunningAmounts({ open: 1_740_958, dueDate: "2026-09-16", date: "2026-10-16", fee: 5_000, flatFee: true, interestRate: 1_027 }),
    intro: "leider haben wir keinen Zahlungseingang erhalten.",
    closing: "Sollten Sie bereits gezahlt haben, ist dieses Schreiben gegenstandslos.",
    ...(layout ? { layout } : {}),
    options,
  });

const BELEGE: [string, Setzen][] = [
  ["Rechnung", rechnung],
  ["Mahnung", mahnung],
];

const optionen = (footerColumns: readonly string[], weitere: Partial<LetterheadOptions> = {}): LetterheadOptions => ({
  ...DEFAULT_OPTIONS,
  footerColumns: [...footerColumns],
  footerCustom: true,
  ...weitere,
});

/** Die Wörter des Fußes je Spalte; `marken` sind die ersten Wörter der Spalten, die alle auf einer Zeile stehen */
function spalten(pdf: Uint8Array, marken: string[]): { start: number; woerter: Wort[] }[] {
  const alle = woerter(pdf)!;
  const erste = marken.map((marke) => {
    const treffer = alle.filter((wort) => wort.text === marke).sort((a, b) => b.oben - a.oben)[0];
    expect(treffer, `„${marke}“ steht im Fuß`).toBeDefined();
    return treffer!;
  });
  for (const marke of erste) expect(marke.oben).toBeCloseTo(erste[0]!.oben, 0);
  const fuss = alle.filter((wort) => wort.oben >= erste[0]!.oben - 1);
  return erste.map(({ links }, i) => ({
    start: links,
    woerter: fuss.filter((wort) => wort.links >= links - 1 && wort.links < (erste[i + 1]?.links ?? Infinity) - 1),
  }));
}

/** Kein Text über die Satzbreite, keiner in der Lücke zur nächsten Spalte, keine Spalte schmaler als 25 mm */
function pruefeSatz(fuss: ReturnType<typeof spalten>) {
  expect(fuss[0]!.start, "erste Spalte an der Fluchtlinie").toBeCloseTo(LINKS, 0);
  fuss.forEach((spalte, i) => {
    const ende = i + 1 < fuss.length ? fuss[i + 1]!.start - LUECKE : RECHTS;
    expect(ende - spalte.start, `Breite von Spalte ${i + 1}`).toBeGreaterThanOrEqual(25 * PT - 1);
    expect(
      spalte.woerter.filter((wort) => wort.rechts > ende + 1).map((wort) => wort.text),
      `über den Rand von Spalte ${i + 1}`,
    ).toEqual([]);
  });
}

/** Die Zeilen einer Spalte von oben nach unten, ohne Umbruchstellen (U+200B) */
function zeilen(spalte: { woerter: Wort[] }): string[] {
  const reihen: Wort[][] = [];
  for (const wort of spalte.woerter.toSorted((a, b) => a.oben - b.oben || a.links - b.links)) {
    const reihe = reihen.at(-1);
    if (reihe && Math.abs(reihe[0]!.oben - wort.oben) < 2) reihe.push(wort);
    else reihen.push([wort]);
  }
  return reihen.map((reihe) =>
    reihe
      .toSorted((a, b) => a.links - b.links)
      .map((wort) => wort.text)
      .join(" "),
  );
}

/** So viele Zeilen hat die höchste Spalte */
const hoehe = (fuss: string[][]) => Math.max(...fuss.map((spalte) => spalte.length));

describe.skipIf(!hatPdftotext)("Fußzeile: Spalten nach Inhalt breit (#1649)", () => {
  describe.each(BELEGE)("%s", (_art, setzen) => {
    describe.each(FASSUNGEN)("%s", (_name, layout) => {
      it("kurze Kontaktspalte, lange Bankspalte: Die Zeile mit der IBAN bricht nicht um", () => {
        const fuss = spalten(setzen(layout, optionen(["KONTAKT\n{telefon}", "BANK\nGeschäftskonto {bank}, IBAN {iban}", "STEUER\n{steuernummer}"])), [
          "KONTAKT",
          "BANK",
          "STEUER",
        ]);
        pruefeSatz(fuss);
        expect(zeilen(fuss[1]!)).toEqual(["BANK", `Geschäftskonto Commerzbank, IBAN ${IBAN}`]);
      });

      it("GmbH mit drei Spalten und den Registerangaben als vierter: kein Wort getrennt, die IBAN in einer Zeile", () => {
        const fuss = spalten(
          setzen(
            layout,
            optionen(
              DEFAULT_FOOTER_COLUMNS.map((spalte, i) => `S${i + 1}\n${spalte}`),
              { legalPosition: "spalte" },
            ),
            gmbhSeller,
          ),
          ["S1", "S2", "S3", "Sitz"],
        );
        pruefeSatz(fuss);
        expect(zeilen(fuss[0]!)).toContain("rechnung@mustermann.example");
        expect(zeilen(fuss[1]!)).toContain(`IBAN ${IBAN}`);
        expect(fuss[3]!.woerter.map((wort) => wort.text)).toContain("Charlottenburg,");
      });

      it("passt jede Zeile in gleich breite Spalten, bleiben sie gleich breit", () => {
        const fuss = spalten(setzen(layout, optionen(["EINS\n{telefon}", "ZWEI\n{bic}", "DREI\n{steuernummer}"])), ["EINS", "ZWEI", "DREI"]);
        pruefeSatz(fuss);
        const schritt = (RECHTS - LINKS + LUECKE) / 3;
        expect(fuss[1]!.start - fuss[0]!.start).toBeCloseTo(schritt, 0);
        expect(fuss[2]!.start - fuss[1]!.start).toBeCloseTo(schritt, 0);
      });

      it("ein Wort, breiter als das ganze Blatt, lässt den anderen Spalten ihre Mindestbreite und ihre Wörter", () => {
        const fuss = spalten(setzen(layout, optionen(["EINS", `ZWEI\n${"W".repeat(120)}`, "DREI\nBetriebshaftpflichtversicherung", "VIER\n{steuernummer}"])), [
          "EINS",
          "ZWEI",
          "DREI",
          "VIER",
        ]);
        pruefeSatz(fuss);
        expect(zeilen(fuss[2]!)).toEqual(["DREI", "Betriebshaftpflichtversicherung"]);
        expect(zeilen(fuss[1]!).slice(1).join("")).toBe("W".repeat(120));
      });
    });

    it("„Werte bündig“: Beschriftung und Wert zählen zusammen, die IBAN bricht nicht um", () => {
      const fuss = spalten(
        setzen(
          { id: "klar", optionen: { fassung: "standard" } },
          optionen(["KONTAKT", "BANK\nBankverbindung: | {iban}\nBIC: | {bic}", "STEUER\n{steuernummer}", "WEITER"], { footerAlignValues: true }),
        ),
        ["KONTAKT", "BANK", "STEUER", "WEITER"],
      );
      pruefeSatz(fuss);
      expect(zeilen(fuss[1]!)).toEqual(["BANK", `Bankverbindung: ${IBAN}`, "BIC: COBADEFFXXX"]);
    });

    it("reicht der Platz nicht für alles, bricht die IBAN um und nicht die E-Mail-Adresse", () => {
      const fuss = spalten(
        setzen(
          { id: "klar", optionen: { fassung: "standard" } },
          optionen(["FIRMA\n{firma}", "Bank: | GELDHAUS\nIBAN: | {iban}", "Tel.: | TELEFON\nE-Mail: | {email}", "St.-Nr.: | STEUER\nUSt-IdNr.: | {ustid}"], {
            footerAlignValues: true,
          }),
        ),
        ["FIRMA", "Bank:", "Tel.:", "St.-Nr.:"],
      );
      pruefeSatz(fuss);
      expect(zeilen(fuss[2]!)).toEqual(["Tel.: TELEFON", "E-Mail: rechnung@mustermann.example"]);
      // Die IBAN bricht an einem ihrer Leerzeichen um
      expect(zeilen(fuss[1]!).join(" ")).toBe(`Bank: GELDHAUS IBAN: ${IBAN}`);
      expect(zeilen(fuss[1]!)).toHaveLength(3);
    });

    it("misst ausgezeichneten Text in seinem Schnitt", () => {
      const fuss = spalten(setzen(undefined, optionen(["EINS", "ZWEI\n*Geschäftskonto IBAN {iban}*", "DREI", "VIER\n{steuernummer}"])), [
        "EINS",
        "ZWEI",
        "DREI",
        "VIER",
      ]);
      pruefeSatz(fuss);
      expect(zeilen(fuss[1]!)).toEqual(["ZWEI", `Geschäftskonto IBAN ${IBAN}`]);
    });
  });

  // Der Platz reicht nicht für jede Zeile, die IBAN bekommt genau, was sie braucht: Hier zeigt sich, ob richtig gemessen wird
  it.each(Object.keys(LETTERHEAD_FONTS) as (keyof typeof LETTERHEAD_FONTS)[])("hält die IBAN in einer Zeile, Schrift %s", (font) => {
    const lang = "Bitte immer die Rechnungsnummer und die Kundennummer angeben";
    const fuss = spalten(rechnung(undefined, optionen([`EINS\n${lang}`, `ZWEI\n${lang}\nIBAN {iban}`, `DREI\n${lang}`, "VIER\n{steuernummer}"], { font })), [
      "EINS",
      "ZWEI",
      "DREI",
      "VIER",
    ]);
    pruefeSatz(fuss);
    expect(zeilen(fuss[1]!).at(-1)).toBe(`IBAN ${IBAN}`);
  });

  // Eine von vier Spalten braucht genau die Breite ihres längsten Worts, die übrigen füllen sich mit Text
  const LANG = "Bitte immer die Rechnungsnummer und die Kundennummer angeben, sonst dauert die Zuordnung";
  const voll = (spalte: string, weitere: Partial<LetterheadOptions> = {}, seller: Seller = sampleSeller) =>
    zeilen(
      spalten(rechnung(undefined, optionen([`EINS\n${LANG}`, `ZWEI\n${spalte}`, `DREI\n${LANG}`, `VIER\n${LANG}\n{steuernummer}`], weitere), seller), [
        "EINS",
        "ZWEI",
        "DREI",
        "VIER",
      ])[1]!,
    );

  it("hält auch eine ausländische IBAN zusammen", () => {
    expect(voll(`${LANG}\nIBAN {iban}`, {}, { ...sampleSeller, iban: "AT611904300234573201" }).at(-1)).toBe("IBAN AT61 1904 3002 3457 3201");
  });

  it("misst ein ausgezeichnetes Wort in seinem Schnitt, wenn nur die Wörter passen", () => {
    expect(voll(`${LANG}\n*{email}*`, {}, { ...sampleSeller, email: "buchhaltung@mustermannco.example" }).at(-1)).toBe("buchhaltung@mustermannco.example");
  });

  it("„Werte bündig“: hält Wert und Beschriftung ganz, wenn nur die Wörter passen", () => {
    expect(voll("E-Mail: | Landschaftsgärtnermeisterbetrieb", { footerAlignValues: true })).toEqual(["ZWEI", "E-Mail: Landschaftsgärtnermeisterbetrieb"]);
    expect(voll("Umsatzsteuer-Identnummer: | {ustid}", { footerAlignValues: true })).toEqual(["ZWEI", "Umsatzsteuer-Identnummer: DE123456789"]);
    expect(voll(`Rechnungsanschrift: | ${LANG}`, { footerAlignValues: true })[1]).toMatch(/^Rechnungsanschrift: Bitte/);
  });

  it("„Werte bündig“: Eine lange Beschriftung lässt keinen Platz leer, den die IBAN braucht", () => {
    const fuss = spalten(
      rechnung(
        { id: "klar", optionen: { fassung: "standard" } },
        optionen(["Umsatzsteuer-Identnummer: | {ustid}", "Bank: | {bank}\nIBAN: | {iban}\nBIC: | {bic}", "Tel.: | {telefon}\nE-Mail: | {email}"], {
          footerAlignValues: true,
        }),
      ),
      ["Umsatzsteuer-Identnummer:", "Bank:", "Tel.:"],
    );
    pruefeSatz(fuss);
    expect(zeilen(fuss[1]!)).toContain(`IBAN: ${IBAN}`);
    expect(zeilen(fuss[0]!)).toEqual(["Umsatzsteuer-Identnummer: DE123456789"]);
  });

  it("„Werte bündig“: Neben einer langen Beschriftung passt der längste Wert genau und bleibt ganz", () => {
    const fuss = spalten(
      rechnung(
        undefined,
        optionen(
          [
            "A1\nBitte überweisen Sie auf folgendes Konto: | {iban}\nUSt-IdNr.: | {ustid}",
            "A2\nEingetragen beim Amtsgericht unter der Nummer: | HRB 1234\nWeb: | www.muster.example",
          ],
          { footerAlignValues: true },
        ),
      ),
      ["A1", "A2"],
    );
    pruefeSatz(fuss);
    expect(zeilen(fuss[1]!)).toContain("Web: www.muster.example");
  });

  it("„Werte bündig“: Eine Beschriftung aus mehreren Wörtern darf umbrechen, damit die IBAN ganz bleibt", () => {
    const fuss = spalten(
      rechnung(
        undefined,
        optionen(
          [
            "A1\nIBAN: | {iban}\nBIC: | {bic}",
            "A2\nWeb: | www.muster.example\nWeb: | www.muster.example\nUSt-IdNr.: | {ustid}\nEingetragen beim Amtsgericht: | HRB 1234",
            "A3\nSitz der Gesellschaft: | Berlin\nUmsatzsteuer-Identnummer: | {ustid}",
          ],
          { footerAlignValues: true },
        ),
      ),
      ["A1", "A2", "A3"],
    );
    pruefeSatz(fuss);
    expect(zeilen(fuss[0]!)).toEqual(["A1", `IBAN: ${IBAN}`, "BIC: COBADEFFXXX"]);
    expect(zeilen(fuss[1]!)).toContain("Web: www.muster.example");
    expect(zeilen(fuss[2]!)).toContain("Umsatzsteuer-Identnummer: DE123456789");
  });

  it("trennt eine Webadresse nicht, die in ihre Spalte passt", () => {
    // Typst bricht Wörter mit „www.“ von sich aus um
    const texte = [
      "A1\nBIC: {bic}\nGeschäftsführung: Erika Mustermann\nWeb: www.mustermann-gartenbau.example\nKreditinstitut: {bank}",
      "A2\nKreditinstitut: Sparkasse Musterstadt-Umland\n{strasse}",
      "A3\nBitte immer die Rechnungsnummer angeben\nWeb: www.muster.example",
      "A4\nTel.: {telefon}\nUmsatzsteuer-Identnummer: {ustid}\nBIC: {bic}\nBankverbindung: {iban}",
    ];
    const fuss = spalten(rechnung(undefined, optionen(texte, { font: "plex-serif" })), ["A1", "A2", "A3", "A4"]);
    pruefeSatz(fuss);
    expect(fuss[2]!.woerter.map((wort) => wort.text)).toContain("www.muster.example");
    const mitHttps = spalten(rechnung(undefined, optionen([...texte.slice(0, 2), texte[2]!.replace("www.", "https://"), texte[3]!], { font: "plex-serif" })), [
      "A1",
      "A2",
      "A3",
      "A4",
    ]);
    expect(mitHttps[2]!.woerter.map((wort) => wort.text)).toContain("https://muster.example");
  });

  it("hält auch eine IBAN mitten in einer Zeile zusammen, wenn der Fuß dadurch nicht höher wird", () => {
    const texte = [
      "A1\nBank: {bank}\nKreditinstitut: {bank}",
      "A2\nIBAN: {iban}\nBIC der Bank: {bic}",
      "A3\nE-Mail: {email}\nBitte überweisen Sie auf folgendes Konto: {iban}",
    ];
    const fuss = spalten(rechnung(undefined, optionen(texte, { font: "libre-franklin" })), ["A1", "A2", "A3"]);
    pruefeSatz(fuss);
    expect(zeilen(fuss[1]!)).toContain(`IBAN: ${IBAN}`);
    expect(zeilen(fuss[2]!).join("\n")).toContain(IBAN);
    expect(hoehe(fuss.map(zeilen))).toBe(4);
  });

  it("hält nur die IBAN zusammen und trennt kein Wort davor oder dahinter", () => {
    const text = "Bitte immer die Rechnungsnummer und die Kundennummer angeben";
    const bank = (spalte: string, seller: Partial<Seller>) => {
      const texte = [`EINS\n${text}\n{steuernummer}`, `ZWEI\n${spalte}`, `DREI\n${text}, sonst dauert die Zuordnung`];
      const fuss = spalten(rechnung(undefined, optionen(texte), { ...sampleSeller, ...seller }), ["EINS", "ZWEI", "DREI"]);
      pruefeSatz(fuss);
      return zeilen(fuss[1]!).join("\n");
    };
    // Diese IBAN endet auf eine volle Vierergruppe, das nächste Wort sieht aus wie ihr Ende
    const at = "AT61 1904 3002 3457 3201";
    expect(bank("IBAN {iban} {bank}", { iban: "AT611904300234573201", bank: "Raiffeisenbank Tirol" })).toMatch(
      new RegExp(`IBAN ${at}\\sRaiffeisenbank\\sTirol`),
    );
    expect(bank("{iban} {bic}XXX", { iban: "AT611904300234573201", bic: "BTVAAT22" })).toMatch(new RegExp(`${at}\\sBTVAAT22XXX`));
    expect(bank("Bank für Sozialwirtschaft BIC {bic} IBAN {iban}", { bic: "BFSWDE33" })).toMatch(new RegExp(`BIC BFSWDE33\\sIBAN ${IBAN}`));
  });

  it("macht den Fuß auch neben einer langen Webadresse nicht höher als mit gleich breiten Spalten", () => {
    const texte = [
      "A1\nIBAN {iban}\nBIC {bic}\n{bank}",
      "A2\nSteuernummer {steuernummer}\nhttps://www.mustermann-consulting.example/kontakt/rechnungen/zahlungsbedingungen",
    ];
    const fuss = spalten(rechnung({ id: "modern" }, optionen(texte, { legalPosition: "spalte" }), gmbhSeller), ["A1", "A2", "Sitz"]);
    pruefeSatz(fuss);
    expect(hoehe(fuss.map(zeilen))).toBeLessThanOrEqual(5);
    expect(zeilen(fuss[0]!)).toContain(`IBAN ${IBAN}`);
  });

  /** Zeilen je Spalte im Fuß einer GmbH mit den Standardspalten und den Registerangaben als vierter */
  const gmbhFuss = (seller: Seller, font: LetterheadOptions["font"]) => {
    const eigene = DEFAULT_FOOTER_COLUMNS.map((spalte) => spalte.replace("{firma}", "FIRMA"));
    const fuss = spalten(rechnung({ id: "modern" }, optionen(eigene, { legalPosition: "spalte", font }), seller), [
      "FIRMA",
      "Commerzbank",
      "Steuernummer",
      "Sitz",
    ]);
    pruefeSatz(fuss);
    return fuss.map(zeilen);
  };
  it("macht den Fuß einer GmbH nicht höher als mit gleich breiten Spalten, auch neben einer langen E-Mail-Adresse", () => {
    const email = "buchhaltung@mustermann-gartenbau.example";
    const fuss = gmbhFuss({ ...gmbhSeller, email }, "plex-sans");
    expect(fuss[0]).toContain(email);
    expect(hoehe(fuss)).toBe(5);
  });

  it("trennt keine IBAN, nur damit der Fuß niedriger wird als mit gleich breiten Spalten", () => {
    // In dieser Schrift ginge es mit vier Zeilen, dann bräche die IBAN um
    const fuss = gmbhFuss(gmbhSeller, "source-sans");
    expect(fuss[1]).toContain(`IBAN ${IBAN}`);
    expect(hoehe(fuss)).toBe(5);
  });

  it("hält eine IBAN nur zusammen, wenn der Fuß dadurch nicht höher wird", () => {
    const fuss = (text: string) =>
      spalten(rechnung(undefined, optionen([`EINS\n${text}`, "ZWEI\nIBAN {iban}", `DREI\n${text}`, `VIER\n${text}`])), ["EINS", "ZWEI", "DREI", "VIER"]).map(
        zeilen,
      );
    const kurz = fuss("Bitte geben Sie bei jeder Zahlung immer die");
    expect([hoehe(kurz), kurz[1]]).toEqual([3, ["ZWEI", `IBAN ${IBAN}`]]);
    const lang = fuss("Bitte geben Sie bei jeder Zahlung immer die Rechnungsnummer");
    expect([hoehe(lang), lang[1]!.length]).toEqual([3, 3]);
  });

  // Beispiele aus einem Vergleich mit zufälligen Fußzeilen
  const RAIFFEISEN = { iban: "AT611904300234573201", bank: "Raiffeisenbank Tirol", bic: "BTVAAT22" };
  const knapp = (texte: string[], font: LetterheadOptions["font"], seller: Partial<Seller> = {}, footerAlignValues = false) => {
    const eigene = texte.map((text, i) => `A${i + 1}\n${text}`);
    const fuss = spalten(
      rechnung(undefined, optionen(eigene, { font, footerAlignValues }), { ...sampleSeller, ...seller }),
      texte.map((_, i) => `A${i + 1}`),
    );
    pruefeSatz(fuss);
    return fuss.map(zeilen);
  };

  it("eine IBAN mitten in einer Zeile macht den Fuß nicht höher als mit gleich breiten Spalten", () => {
    const fuss = knapp(
      [
        "Geschäftsführung: | Erika Mustermann, Max Mustermann\nE-Mail: | info@muster.example",
        "Geschäftsführung: | Erika Mustermann\nWeb: | www.mustermann-gartenbau.example",
        "Telefon im Büro: | {telefon}\n{firma}\n{bank}, {iban} {bic}",
      ],
      "inter",
      {},
      true,
    );
    expect(hoehe(fuss)).toBe(5);
  });

  it("hält neben einer zu langen Webadresse eine IBAN ganz, die auch in gleich breite Spalten passt", () => {
    const fuss = knapp(
      [
        "Tel.: {telefon}\nhttps://www.mustermann-consulting.example/kontakt/rechnungen",
        "Umsatzsteuer-Identnummer: {ustid}\nBIC der Bank: {bic}",
        "{bank}, {iban} {bic}\nwww.mustermann-consulting.example/agb",
      ],
      "figtree",
      RAIFFEISEN,
    );
    expect(fuss[2]!.join("\n")).toContain("AT61 1904 3002 3457 3201");
  });

  it("schiebt eine IBAN, die nicht in ihre Spalte passt, nicht in die Nachbarspalte", () => {
    // Mit den Registerangaben fünf Spalten, die übrigen sind voll: Keine wird breiter als ein Fünftel
    const voll = "W".repeat(60);
    const texte = ["A1\nIBAN {iban}", `A2\n${voll}`, `A3\n${voll}`, `A4\n${voll}\n{steuernummer}`];
    const fuss = spalten(rechnung({ id: "modern" }, optionen(texte, { legalPosition: "spalte" }), gmbhSeller), ["A1", "A2", "A3", "A4", "Sitz"]);
    pruefeSatz(fuss);
    expect(zeilen(fuss[0]!).join(" ")).toBe(`A1 IBAN ${IBAN}`);
  });

  it.each(["(IBAN {iban})", "IBAN {iban}."])("misst Satzzeichen an der IBAN mit: %s", (text) => {
    const agb = "Es gelten unsere Allgemeinen Geschäftsbedingungen, zuletzt geändert am 1. Januar 2026";
    const eigene = [`A1\n${agb}`, `A2\n${agb}`, `A3\n${agb}`, `Z\n${text}`];
    const fuss = spalten(rechnung(undefined, optionen(eigene)), ["A1", "A2", "A3", "Z"]);
    pruefeSatz(fuss);
    expect(zeilen(fuss[3]!)).toEqual(["Z", text.replace("{iban}", IBAN)]);
  });

  it("trennt keine BIC, deren Anfang wie eine Vierergruppe der IBAN aussieht", () => {
    const fuss = knapp(
      [
        "Geschäftsführung: | Erika Mustermann\nUmsatzsteuer-Identifikationsnummer: | {ustid}\nE-Mail: | {email}\nSitz der Gesellschaft: | Berlin",
        "Bank: | {bank}",
        "Sitz der Gesellschaft: | Berlin\n{bank}, {iban} {bic}\n{firma}",
      ],
      "inter",
      RAIFFEISEN,
      true,
    );
    expect(fuss[2]!.join(" ").split(" ")).toContain("BTVAAT22");
  });

  it("zählt „BIC“ hinter der IBAN nicht als ihr Ende", () => {
    const fuss = knapp(
      [
        "Bank: {bank}\nBIC der Bank: {bic}",
        "St.-Nr.: {steuernummer}\nKreditinstitut: Sparkasse Musterstadt-Umland",
        "{strasse}\nIBAN {iban} BIC {bic}\nBIC der Bank: {bic}",
        "www.mustermann-consulting.example/agb\nIBAN {iban} BIC {bic}\nUmsatzsteuer-Identifikationsnummer: {ustid}",
      ],
      "plex-serif",
      RAIFFEISEN,
    );
    expect(hoehe(fuss)).toBe(5);
  });

  it("Passen nicht einmal die Wörter nebeneinander, bleibt der Fuß trotzdem niedrig", () => {
    const web = "https://www.mustermann-consulting.example/kontakt/rechnungen";
    const agb = "Es gelten unsere Allgemeinen Geschäftsbedingungen, zuletzt geändert am 1. Januar 2026, einsehbar auf unserer Website";
    const seller = { ...sampleSeller, email: "buchhaltung@mustermann-gartenbau.example" };
    const spaltenTexte = ["EINS\n{strasse}\n{plz} {ort}", `ZWEI\n{telefon}\n${web}`, "DREI\n{bank}\nIBAN {iban}\n{email}", `VIER\n{steuernummer}\n${agb}`];
    const fuss = spalten(rechnung(undefined, optionen(spaltenTexte), seller), ["EINS", "ZWEI", "DREI", "VIER"]);
    pruefeSatz(fuss);
    expect(hoehe(fuss.map(zeilen))).toBeLessThanOrEqual(6);
    expect(zeilen(fuss[0]!)).toEqual(["EINS", "Lindenstraße 12", "10969 Berlin"]);
  });

  it("setzt den Beleg auch, wenn eine Spalte erst mit ihrer ganzen Zeile niedriger wird", () => {
    const text = "Bitte geben Sie bei jeder Zahlung immer";
    const fuss = spalten(rechnung(undefined, optionen([`EINS\n${text}`, "ZWEI\nGeschäftskonto Commerzbank, IBAN {iban}", `DREI\n${text}`])), [
      "EINS",
      "ZWEI",
      "DREI",
    ]);
    pruefeSatz(fuss);
    expect(zeilen(fuss[1]!)).toEqual(["ZWEI", `Geschäftskonto Commerzbank, IBAN ${IBAN}`]);
  });

  it("setzt den Beleg auch, wenn auf ein Leerzeichen ein kombinierendes Zeichen folgt", () => {
    const name = "Erika \u0301Mustermann";
    expect(() => renderInvoicePdf({ ...sampleDocument(), seller: { ...gmbhSeller, name } })).not.toThrow();
  });
});

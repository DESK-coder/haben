import { istGegenstand, KEIN_VORSTEUERABZUG, PRIVATENTNAHME, type ExpenseCategory } from "./kontenplan.ts";
import { bruttoAnteile } from "./beleg-anteile.ts";
import { distribute } from "./rabatt.ts";
import { anteilInCent, roundHalfAwayFromZero, taxOf, type BasisPoints, type Cents } from "./money.ts";

/** Voller Vorsteuerabzug in Basispunkten */
export const VOLLER_ABZUG: BasisPoints = 10_000;

/**
 * Abziehbarer Anteil der Vorsteuer eines Belegs. Kleinunternehmer ziehen nie ab: Ihre Umsätze sind steuerfrei
 * (§ 19 Abs. 1 Satz 1 UStG) und schließen den Abzug aus (§ 15 Abs. 2 Satz 1 Nr. 1, Abs. 3 Satz 2 UStG), auch gegen
 * eine Angabe am Beleg. Sonst gilt die Angabe am Beleg, ohne sie die Vorgabe der Firmendaten.
 */
export function abziehbarerAnteil(firma: { kleinunternehmer: boolean; ohneVorsteuerabzug: boolean }, amBeleg: BasisPoints | null): BasisPoints {
  if (firma.kleinunternehmer) return 0;
  return amBeleg ?? (firma.ohneVorsteuerabzug ? 0 : VOLLER_ABZUG);
}

/** Gebuchte Bestände ohne Anteil behalten ihren Boolean; heutige Firmendaten gehören nicht in historische Leser. */
export function gespeicherterAnteil(doc: { vorsteuerAnteil?: BasisPoints | null; vorsteuerAbzug?: boolean }, amSatz?: BasisPoints | null): BasisPoints {
  return amSatz ?? doc.vorsteuerAnteil ?? (doc.vorsteuerAbzug === false ? 0 : VOLLER_ABZUG);
}

/** § 15 Abs. 4 UStG (https://www.gesetze-im-internet.de/ustg_1980/__15.html): wirtschaftlich zugeordneter Teil. */
export function abziehbareSteuer(tax: Cents, anteil: BasisPoints): Cents {
  return roundHalfAwayFromZero((tax * anteil) / VOLLER_ABZUG);
}

/** Der Abzug einer betrieblichen Zeile darf ihre gespeicherte Steuer nicht übersteigen. Stimmen
 * die Rundungscent der Verteilung nach Netto damit überein, bleibt die bisherige Aufteilung. */
export function verteileVorsteuer(
  lines: readonly { taxRate: BasisPoints; net: Cents; tax: Cents }[],
  amounts: readonly { taxRate: BasisPoints; tax: Cents }[],
): Cents[] {
  const anteile = lines.map(() => 0);
  for (const { taxRate, tax } of amounts) {
    const idx = lines.flatMap((p, i) => (p.taxRate === taxRate ? [i] : []));
    const nachNetto = distribute(
      tax,
      idx.map((i) => lines[i]!.net),
    );
    const begrenzt = idx.map((i, k) => Math.min(Math.max(nachNetto[k]!, Math.min(0, lines[i]!.tax)), Math.max(0, lines[i]!.tax)));
    // let: Jede Position bekommt höchstens den nach den vorherigen Positionen noch offenen Steuerbetrag.
    let rest = tax - begrenzt.reduce((a, b) => a + b, 0);
    for (const [k, i] of idx.entries()) {
      if (!rest) break;
      const grenze = rest > 0 ? Math.max(0, lines[i]!.tax) : Math.min(0, lines[i]!.tax);
      const ausgleich = Math.sign(rest) * Math.min(Math.abs(rest), Math.abs(grenze - begrenzt[k]!));
      begrenzt[k]! += ausgleich;
      rest -= ausgleich;
    }
    idx.forEach((i, k) => {
      anteile[i] = rest === 0 ? begrenzt[k]! : nachNetto[k]!;
    });
  }
  return anteile;
}

/** Gemeinsamer Anschluss der bestehenden Boolean-Aufrufer und neuer Beleganteile. */
export function buchungsAnteil(abzug: boolean | BasisPoints, amSatz?: BasisPoints | null): BasisPoints {
  return gespeicherterAnteil({ vorsteuerAnteil: typeof abzug === "number" ? abzug : null, vorsteuerAbzug: abzug !== false }, amSatz);
}

/**
 * Anteile, die ein neuer Entwurf von einem vorhandenen Beleg übernimmt (Beleg duplizieren, #1295); null erbt. Gebucht
 * steht am Beleg der angewandte Anteil, auch wenn er nur aus den Firmendaten kam. Übernommen wird er deshalb nur, wo er
 * von der heutigen `vorgabe` (abziehbarerAnteil ohne Angabe am Beleg) abweicht, etwa ein Teilabzug nach § 15 Abs. 4
 * UStG; sonst folgt der Entwurf den Firmendaten. Ein Satz behält seinen Anteil nur, wo er von dem des Belegs abweicht.
 */
export function uebernommeneAnteile(
  beleg: { gebucht: boolean; vorsteuerAnteil?: BasisPoints | null; vorsteuerAbzug?: boolean },
  saetze: readonly (BasisPoints | null)[],
  vorgabe: BasisPoints,
): { beleg: BasisPoints | null; saetze: (BasisPoints | null)[] } {
  const anteil = beleg.gebucht ? gespeicherterAnteil(beleg) : (beleg.vorsteuerAnteil ?? null);
  return {
    beleg: anteil === vorgabe ? null : anteil,
    saetze: saetze.map((satz) => (satz === null || satz === anteil ? null : satz)),
  };
}

type Kontierung = {
  category: string | null;
  taxRate: BasisPoints;
  net?: Cents | null;
  tax?: Cents | null;
  originalNet?: Cents | null;
  parentId?: number | null;
};

/**
 * § 15 Abs. 1 Satz 2 UStG, UStAE 15.2c Abs. 1–2 und 5 (#2078): Unter 10 % unternehmerischer Nutzung entfällt der
 * Abzug für den ganzen Gegenstand. Gespeichert sind die Cent, kein Satz. Deshalb mit der wie beim Abspalten gerundeten
 * 90-%-Entnahme vergleichen: Bei 119,05 € sind auch 107,15 € noch genau an der Grenze. Gutschriften spiegeln den Betrag.
 */
export function unterMindestnutzung(category: string | null, gesamt: Cents, privat: Cents, fremdSatz?: BasisPoints): boolean {
  if (!istGegenstand(category)) return false;
  // In Belegwährung bleibt nur das Netto. Auch dort die Grenze aus gerundetem Brutto minus gerundeter Steuer bilden.
  const grenze = fremdSatz === undefined ? anteilInCent(gesamt, 90) : bruttoAnteile({ net: gesamt, tax: taxOf(gesamt, fremdSatz) }, 90).private.net;
  return Math.abs(privat) > Math.abs(grenze);
}

/** Nur eine verknüpfte Entnahme gehört zum Gegenstand. Bei Fremdwährung zählt das Netto laut Beleg, auch ohne Eurokurs. */
function gegenstaendeOhneAbzug(positionen: readonly Kontierung[]): Set<Kontierung> {
  const treffer = new Set<Kontierung>();
  for (const p of positionen) {
    if (p.category !== PRIVATENTNAHME || !p.parentId) continue;
    const bezug = positionen[p.parentId - 1];
    if (!bezug || bezug.net == null || p.net == null) continue;
    const betrieb = bezug.originalNet ?? bezug.net + (bezug.tax ?? 0);
    const privat = p.originalNet ?? p.net + (p.tax ?? 0);
    if (unterMindestnutzung(bezug.category, betrieb + privat, privat, bezug.originalNet == null ? undefined : bezug.taxRate)) treffer.add(bezug);
  }
  return treffer;
}

const geschenkOhneAbzug = (p: Kontierung) => p.category !== null && KEIN_VORSTEUERABZUG.has(p.category as ExpenseCategory);

/** Beim Buchen gilt für diese Sätze 0, auch gegen die Angabe am Beleg. Zu 0 % gibt es keine Vorsteuer zu verlieren. */
export function saetzeOhneVorsteuerabzug(positionen: readonly Kontierung[]): ReadonlySet<BasisPoints> {
  return ausgeschlosseneSaetze(positionen, gegenstaendeOhneAbzug(positionen));
}

function ausgeschlosseneSaetze(positionen: readonly Kontierung[], gegenstaende: ReadonlySet<Kontierung>) {
  return new Set(positionen.filter((p) => p.taxRate !== 0 && (geschenkOhneAbzug(p) || gegenstaende.has(p))).map((p) => p.taxRate));
}

/**
 * Der Abzugsanteil gilt je Steuersatz. Bei gemischtem Abzug verlöre eine andere Position ihre Vorsteuer. Ohne Abzug
 * nach Firma oder Beleg verliert sie nichts. Selbst geschuldete Steuer zählte die EÜR als gezahlte Umsatzsteuer
 * statt als nicht abziehbar (journal-euer.ts).
 */
export function vorsteuerabzugProblem(
  positionen: readonly Kontierung[],
  reverseCharge: string | null,
  anteil: (taxRate: BasisPoints) => BasisPoints = () => VOLLER_ABZUG,
): string | null {
  const gegenstaende = gegenstaendeOhneAbzug(positionen);
  if (reverseCharge && gegenstaende.size)
    return "Gegenstände unter 10 % betrieblicher Nutzung bucht Haben nicht mit § 13b oder innergemeinschaftlichem Erwerb.";
  if (reverseCharge && positionen.some(geschenkOhneAbzug)) return "Nicht abziehbare Geschenke bucht Haben nicht mit § 13b oder innergemeinschaftlichem Erwerb.";
  const saetze = ausgeschlosseneSaetze(positionen, gegenstaende);
  const gemischt = positionen.find(
    (p) => saetze.has(p.taxRate) && !geschenkOhneAbzug(p) && !gegenstaende.has(p) && p.category !== PRIVATENTNAHME && anteil(p.taxRate) > 0,
  );
  if (!gemischt) return null;
  const grund = [...gegenstaende].some((p) => p.taxRate === gemischt.taxRate)
    ? "Bei weniger als 10 % betrieblicher Nutzung entfällt die Vorsteuer."
    : "Nicht abziehbare Geschenke haben keine Vorsteuer:";
  return `${grund} Eine andere Position mit demselben Steuersatz braucht einen eigenen Beleg.`;
}

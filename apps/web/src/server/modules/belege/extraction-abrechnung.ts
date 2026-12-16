import { distribute, taxIncluded, type BasisPoints, type Cents } from "@haben/core";
import { z } from "zod";
import { betraegeJeSatz } from "./belegbetraege.ts";
import { decimalToCentsGerundet } from "./betrag-lesen.ts";

/*
 * Abrechnung über einen Zeitraum (#3005): Das Dokument nennt die Kosten („Ihr Anteil für den Abrechnungszeitraum“, „Ihre
 * Gesamtkosten“, „Abrechnungsbetrag“), daneben die geleisteten Vorauszahlungen oder Abschläge und daraus einen Saldo
 * („Ihr Guthaben“, „Ihre Nachzahlung“, „Restbetrag“).
 *
 * In Haben sind Vorauszahlungen und Abschläge schon beim Bezahlen Aufwand (#3012). Die Abrechnung trägt daher nur die
 * Differenz: ein Guthaben ist eine Gutschrift über den negativen Betrag („Erstattet bereits Bezahltes“), eine Nachzahlung
 * ein Beleg über den positiven. Die Kosten selbst stehen nicht als Betrag, sonst zählten die Abschläge doppelt.
 *
 * Gerechnet wird am Rechenweg des Belegs, nicht am Saldo allein: Aufwand minus Zahlungen, in der Größe, die der Beleg
 * druckt; die Richtung gibt der Rechenweg — ein Guthaben bucht negativ, eine Nachzahlung positiv. Der Haken
 * `istGutschrift` zählt dabei nicht: er heißt „Gutschrift zu unseren Gunsten“ und trifft damit auch ein Guthaben, das
 * Modell setzt ihn dort richtig und kippte bisher den Betrag. Ein Storno steht am gedruckten Minus der Zeilen; erst ein
 * zweites Minus am Saldo oder an allen Zahlungen macht ihn aus, das Minus an den Kosten allein bleibt beim Rechenweg —
 * solange eine zweite Zeile daneben steht. Steht keine daneben, ist das Minus der Kostenzeile die einzige Spur und der
 * Beleg bleibt ein Storno (#3062). Geht der gedruckte Saldo nicht auf, bleibt die Auslesung stehen und der Hinweis nennt
 * den Widerspruch — geraten wird nicht. Fehlt der Saldo, sagt der Hinweis, woher die Richtung kommt: vom Storno oder aus
 * dem Rechenweg.
 *
 * Die Positionen bleiben die Aufstellung der Kosten (#3005): Sie werden gegen die Kostensumme gehalten, der Betrag gegen
 * den Saldo, und gebucht wird die Differenz. Damit die Maske das nach dem Speichern noch kann, merkt sich der Beleg die
 * drei Zeilen und die Kostensumme (`AbrechnungMerker`, documents.abrechnung); nach dem Speichern ist die Auslesung weg.
 *
 * Die Betragszeilen des Modells sind nur die Aufteilung des Betrags, nicht der Betrag selbst (#3062). Nennt der Beleg
 * bei einer Abrechnung die Kosten, wo der Saldo gehört, ist die Summe der Zeilen der Aufwand statt der Differenz: Dann
 * bleibt der Betrag trotzdem der Rechenweg, und die Differenz wird im Verhältnis der Kosten auf deren Steuersätze
 * geteilt. Was das Modell als „Gesamt“ liest, entscheidet damit nichts — der Rechenweg entscheidet, die gelesene Zahl
 * dient nur der Gegenprobe.
 */

/** Die drei Zeilen einer Abrechnung, wie der Beleg sie druckt; `null` bei allen anderen Belegen */
export const abrechnungSchema = z
  .object({
    aufwand: z
      .string()
      .nullable()
      .describe(
        "Die Kosten des Abrechnungszeitraums, etwa „Ihr Anteil für den Abrechnungszeitraum“, „Ihre Gesamtkosten“ oder „Abrechnungsbetrag“, bei einem Storno mit dem gedruckten Minus, sonst null",
      ),
    zahlungen: z
      .array(z.string())
      .nullable()
      .describe("Die geleisteten Vorauszahlungen und Abschläge, je Zeile ein Betrag ohne Minus, bei einem Storno mit dem gedruckten Minus, sonst null"),
    saldo: z
      .string()
      .nullable()
      .describe(
        "Der Saldo aus Aufwand und Zahlungen, den der Beleg selbst nennt („Ihr Guthaben“, „Ihre Nachzahlung“, „Restbetrag“), ohne Minus, bei einem Storno mit dem gedruckten Minus, sonst null",
      ),
  })
  .nullable()
  .default(null)
  .describe("Nur bei einer Abrechnung über einen Zeitraum mit Vorauszahlungen oder Abschlägen, sonst null");

export type Abrechnung = z.input<typeof abrechnungSchema>;

/** Eine Betragszeile, wie `amounts` sie führt */
export interface Betragszeile {
  taxRate: BasisPoints;
  net: Cents;
  tax: Cents;
}

/** Was die Auslesung als Betrag genommen hat; die Richtung des Belegkopfs zählt bei einer Abrechnung nicht (#3005) */
export interface Gelesen {
  amounts: readonly Betragszeile[];
}

/**
 * Was der Beleg sich als Abrechnung merkt (#3005, documents.abrechnung): die drei Zeilen, die Summe der Kostenpositionen
 * und der Betrag, den der Beleg trägt. Ohne diesen Merker wäre nach dem Speichern nicht mehr zu erkennen, dass die
 * Positionen die Kosten des Zeitraums sind statt der Buchungsgrundlage.
 */
export interface AbrechnungMerker {
  /** Kosten des Abrechnungszeitraums, ohne Vorzeichen wie der Beleg sie druckt */
  aufwand: Cents;
  /** Geleistete Vorauszahlungen und Abschläge, je Zeile, ohne Vorzeichen */
  zahlungen: Cents[];
  /**
   * Saldo laut Beleg mit dem Vorzeichen des Rechenwegs: ein Guthaben negativ, eine Nachzahlung positiv; null, wenn der
   * Beleg keinen nennt. Das Vorzeichen steht hier und nicht allein am Betrag, weil die Maske den Betrag mit dem
   * Eingabewert überschreibt (`documentInput`) — ein falsches Vorzeichen im Feld darf die Richtung des Belegs nach dem
   * Speichern und Neuladen nicht kippen (#3212).
   */
  saldo: Cents | null;
  /** Summe der Kostenpositionen (Netto und Steuer); ohne gelesene Zeilen der Aufwand, denn dann gibt es keine Aufstellung */
  kostensumme: Cents;
  /** Was der Beleg trägt: Aufwand minus Zahlungen, negativ als Guthaben oder Storno */
  betrag: Cents;
}

/** Der Betrag des Belegs, wie der Rechenweg ihn ergibt */
export interface Abrechnungsbetrag {
  amounts: Betragszeile[];
  /** Negativ ist eine Gutschrift („Erstattet bereits Bezahltes“), positiv ein Beleg */
  gross: Cents;
  /** Vorzeichen des Betrags; bei einer Abrechnung entscheidet der Rechenweg, nicht der Belegkopf */
  richtung: 1 | -1;
  /** Die drei Zeilen für documents.abrechnung; `kostensumme` trägt hier den Aufwand (toFields setzt sie aus den Zeilen) */
  merker: AbrechnungMerker;
}

/** Ein gedruckter Betrag ohne Richtung: Negatives egal, gefragt ist die Größe */
const groesse = (text: string | null | undefined): Cents | null => {
  const gelesen = text?.trim() ? decimalToCentsGerundet(text) : null;
  return gelesen === null ? null : Math.abs(gelesen.cents);
};

/**
 * Steht der Betrag mit Minus gedruckt? `groesse` wirft das Vorzeichen weg, weil der Rechenweg es nicht braucht; für den
 * Storno ist es die einzige Spur im Beleg: Eine stornierte Abrechnung druckt auch die Kosten mit Minus (#3005).
 */
export const mitMinusGedruckt = (text: string | null | undefined): boolean => {
  const gelesen = text?.trim() ? decimalToCentsGerundet(text) : null;
  return gelesen !== null && gelesen.cents < 0;
};

/** Der Betrag als Betragszeilen, dazu ob sie aus den Kosten des Zeitraums abgeleitet sind */
interface Aufteilung {
  amounts: Betragszeile[];
  /** Die Auslesung lieferte die Kosten statt des Saldos; die Differenz ist im Verhältnis der Kosten geteilt */
  ausKosten: boolean;
}

/**
 * Der Betrag mit den Betragszeilen des Belegs: Ein Beleg druckt den Saldo samt Steuersatz, Netto und Steuer stehen nicht
 * getrennt darauf. Bei einem Satz rechnet Haben Netto und Steuer aus dem Betrag. Bei mehreren Sätzen bleibt die Aufteilung
 * des Modells, nur die Richtung dreht auf den Rechenweg (#3005, eine Betriebskostenabrechnung trägt regelmäßig 19, 7 und
 * 0 %).
 *
 * Summieren sich die Zeilen dagegen auf den Aufwand, hat die Auslesung die **Kosten** des Zeitraums in die Betragszeilen
 * gelegt statt den Saldo. Der Betrag bleibt dann der Rechenweg (#3062), und die Differenz wird im Verhältnis der Kosten
 * auf deren Steuersätze geteilt: Die Steuer des Belegs gehört zu ihren Kosten, also geht die Vorsteuer im selben
 * Verhältnis zurück, und die Summe bleibt centgenau. Ohne Betragszeile, oder wenn ihre Summe weder Betrag noch Aufwand
 * ergibt, bleibt die Auslesung stehen statt eine Aufteilung zu raten.
 */
function alsBetraege(amounts: readonly Betragszeile[], gross: Cents, aufwand: Cents): Aufteilung | null {
  const [zeile, ...rest] = amounts;
  if (!zeile) return null;
  // Nullzeilen tragen kein Gewicht: ohne Anteil hat die Differenz keinen Verteilschlüssel, und `distribute` liefert lauter
  // Nullen — dann bleibt die Auslesung stehen, statt ein Vorzeichen zu raten (#3062). Die Regel gilt auch für eine einzige
  // Nullzeile: sonst rechnete die Ein-Satz-Zeile aus dem Betrag Netto und Steuer aus und erfände damit einen Satz, den der
  // Beleg nicht ausweist. Sie steht deshalb vor dem Zweig, der eine einzelne Zeile als den Betrag selbst nimmt.
  if (amounts.every((a) => a.net === 0 && a.tax === 0)) return null;
  if (rest.length === 0) {
    const tax = taxIncluded(gross, zeile.taxRate);
    return { amounts: [{ taxRate: zeile.taxRate, net: gross - tax, tax: tax === 0 ? 0 : tax }], ausKosten: false };
  }
  const summe = amounts.reduce<Cents>((total, a) => total + a.net + a.tax, 0);
  if (Math.abs(summe) === Math.abs(gross)) {
    // `0 - x` statt `-x`: eine Nullzeile (0 % Miete) darf kein −0 werden
    const dreht = Math.sign(summe) !== Math.sign(gross);
    return {
      amounts: betraegeJeSatz(
        amounts.map((a) => ({
          taxRate: a.taxRate,
          net: dreht ? 0 - a.net : a.net,
          tax: dreht ? 0 - a.tax : a.tax,
        })),
      ),
      ausKosten: false,
    };
  }
  if (Math.abs(summe) !== Math.abs(aufwand)) return null;
  // Gewicht sind die Nettokosten der Kostenzeile, damit die Differenz im Verhältnis der Nettokosten fällt; `distribute`
  // verteilt centgenau und legt den Rundungsrest auf den größten Anteil. Ohne positives Gewicht in irgendeiner Zeile
  // hätte die Differenz keinen Verteilschlüssel und `distribute` lieferte lauter Nullen — dann bleibt die Auslesung
  // stehen, statt eine Aufteilung von 0 zu behaupten (#3062)
  const anteile = distribute(
    Math.abs(gross),
    amounts.map((a) => Math.abs(a.net)),
  );
  if (anteile.every((a) => a === 0)) return null;
  const richtung = gross < 0 ? -1 : 1;
  // Erst je Steuersatz zusammenfassen, dann die Steuer einmal je Satz rechnen: Rundete Haben den Anteil jeder einzelnen
  // Kostenposition, ergäben zehn Positionen zu 19 % bei 100,00 € Differenz 16,00 € Vorsteuer statt 15,97 € (#3080).
  // Gebucht wird je Steuersatz eine Zeile (#3080): `document_amounts` trägt je Beleg und Satz genau eine Zeile (unique
  // index document_amounts_rate), und dreizehn Positionen zu 0 % kollidierten sonst beim Speichern. Die Aufstellung bleibt
  // mit allen Positionen am Beleg stehen.
  const anteilJeSatz = new Map<BasisPoints, Cents>();
  for (const [i, a] of amounts.entries()) {
    anteilJeSatz.set(a.taxRate, (anteilJeSatz.get(a.taxRate) ?? 0) + (anteile[i] ?? 0));
  }
  return {
    amounts: [...anteilJeSatz].map(([taxRate, anteil]) => {
      const brutto = richtung * anteil;
      const tax = taxIncluded(brutto, taxRate);
      return { taxRate, net: brutto - tax, tax: tax === 0 ? 0 : tax };
    }),
    ausKosten: true,
  };
}

/** Woher das Minus kommt, das eine Abrechnung als Storno ausmacht */
type StornoSpur = "saldo" | "zahlungen" | "kostenzeile";

/**
 * Ist die Abrechnung als Storno gedruckt? Dann tragen die Kosten, die Zahlungen und der Saldo ein Minus, und der Beleg
 * kehrt die Richtung um. Ein Minus an der Kostenzeile allein reicht nicht, solange eine zweite Zeile daneben steht: Manche
 * Abrechnungen drucken den Anteil als Abzug und nennen daneben eine Nachzahlung. Erst ein zweites Minus macht den Storno
 * aus — der gedruckte Saldo, oder ohne Saldo alle Zahlungen. Steht gar keine zweite Zeile daneben, ist das Minus der
 * Kostenzeile die einzige Spur im Beleg; dann bleibt er ein Storno, und der Hinweis sagt, worauf er beruht (#3062).
 */
function stornoSpur(abrechnung: Abrechnung): StornoSpur | null {
  if (!mitMinusGedruckt(abrechnung?.aufwand)) return null;
  const saldo = abrechnung?.saldo;
  if (groesse(saldo) !== null) return mitMinusGedruckt(saldo) ? "saldo" : null;
  const zahlungen = abrechnung?.zahlungen ?? [];
  if (zahlungen.length === 0) return "kostenzeile";
  return zahlungen.every((z) => mitMinusGedruckt(z)) ? "zahlungen" : null;
}

/**
 * Der Rechenweg des Belegs, wie er gedruckt steht: Aufwand minus Zahlungen. `null`, wenn eine Zeile nicht lesbar ist —
 * dann wird nichts geraten.
 */
function rechenweg(abrechnung: Abrechnung): { aufwand: Cents; zahlungen: Cents[]; gezahlt: Cents; differenz: Cents } | null {
  const aufwand = groesse(abrechnung?.aufwand);
  if (aufwand === null) return null;
  const gelesen = (abrechnung?.zahlungen ?? []).map(groesse);
  if (gelesen.some((z) => z === null)) return null;
  const zahlungen = gelesen.map((z) => z ?? 0);
  const gezahlt = zahlungen.reduce<Cents>((summe, z) => summe + z, 0);
  return { aufwand, zahlungen, gezahlt, differenz: aufwand - gezahlt };
}

/**
 * Das Vorzeichen, das der Rechenweg des Belegs ergibt (#3005): Aufwand minus Zahlungen, bei einem Storno umgekehrt.
 * `null` heißt: keine Abrechnung, oder der Rechenweg geht auf null. Der Belegkopf braucht es, wenn sich die Betragszeilen
 * zu null summieren — dann trägt keine von ihnen eine Richtung, und das Kennzeichen „Gutschrift zu unseren Gunsten“ sagt
 * über den Saldo nichts (#3062).
 */
export function abrechnungsRichtung(abrechnung: Abrechnung): 1 | -1 | null {
  const weg = rechenweg(abrechnung);
  if (weg === null || weg.differenz === 0) return null;
  // Nennt der Beleg einen Saldo, muss der Rechenweg ihn ergeben; sonst hat `abrechnungLesen` ihn schon verworfen, und eine
  // Richtung aus einer verworfenen Rechnung wäre geraten (#3062). Dann entscheidet wie ohne Abrechnung der Belegkopf.
  const saldo = groesse(abrechnung?.saldo);
  if (saldo !== null && saldo !== Math.abs(weg.differenz)) return null;
  const gross = stornoSpur(abrechnung) !== null ? -weg.differenz : weg.differenz;
  return gross < 0 ? -1 : 1;
}

/**
 * Nimmt den Betrag aus dem Rechenweg des Belegs (#3005). `null` heißt: keine Abrechnung, oder der Rechenweg geht nicht auf
 * — dann bleibt die Auslesung stehen und ein Hinweis nennt den Grund.
 */
export function abrechnungLesen(abrechnung: Abrechnung, gelesen: Gelesen, betrag: (cents: Cents) => string, warnings: string[]): Abrechnungsbetrag | null {
  // Ohne die Kosten des Zeitraums ist es keine Abrechnung; der Saldo allein sagt nicht, was der Beleg trägt
  const weg = rechenweg(abrechnung);
  if (weg === null) {
    if (groesse(abrechnung?.aufwand) !== null) warnings.push("Abrechnung: eine Zahlung ist nicht lesbar — bitte den Betrag prüfen");
    return null;
  }
  const { aufwand, zahlungen, gezahlt, differenz } = weg;
  // Nennt der Beleg einen Saldo, muss der Rechenweg ihn ergeben; sonst gehört er nicht zu diesen Zeilen. Verglichen wird der
  // Betrag, nicht die Richtung: Aufwand und Zahlungen vertauscht ergeben dieselbe Größe, und das Wort im Beleg
  // („Ihr Guthaben“, „Ihre Nachzahlung“) liest die Auslesung nicht.
  const saldo = groesse(abrechnung?.saldo);
  if (saldo !== null && saldo !== Math.abs(differenz)) {
    warnings.push(
      `Abrechnung: ${betrag(aufwand)} Aufwand und ${betrag(gezahlt)} Zahlungen ergeben nicht den Saldo von ${betrag(saldo)} — bitte den Betrag prüfen`,
    );
    return null;
  }
  if (differenz === 0) {
    warnings.push(`Abrechnung: Aufwand und Zahlungen sind mit ${betrag(aufwand)} gleich — es bleibt kein Betrag zum Buchen`);
    return null;
  }
  // Ohne Saldo im Beleg prüft niemand die Richtung gegen eine gedruckte Zahl: sie kommt dann vom Storno oder aus dem
  // Rechenweg, und der Hinweis sagt, was gilt (#3062)
  const spur = stornoSpur(abrechnung);
  const storno = spur !== null;
  if (saldo === null && gezahlt > 0) {
    warnings.push(
      storno
        ? "Abrechnung: der Saldo fehlt — das Minus an den Zahlungen macht den Storno aus"
        : "Abrechnung: der Saldo fehlt — die Richtung kommt aus dem Rechenweg",
    );
  }
  // Ohne zweite Zeile trägt allein das Minus der Kostenzeile den Storno; der Hinweis nennt die Spur, statt sie zu verschweigen
  if (spur === "kostenzeile") {
    warnings.push("Abrechnung: ohne Saldo und ohne Zahlungen steht der Storno allein am Minus der Kostenzeile");
  }
  // Die Richtung gibt der Rechenweg, bei einem Storno die Umkehr. `istGutschrift` bleibt draußen: das Feld heißt
  // „Gutschrift oder Rechnungskorrektur zu unseren Gunsten“, und genau das ist ein Guthaben — mit dem Haken würde daraus
  // still ein Beleg (#3005).
  const gross = storno ? -differenz : differenz;
  const aufteilung = alsBetraege(gelesen.amounts, gross, aufwand);
  if (aufteilung === null) {
    warnings.push(
      `Abrechnung: die Differenz von ${betrag(Math.abs(gross))} lässt sich nicht auf die Steuersätze des Belegs aufteilen — bitte Netto und Steuer prüfen`,
    );
    return null;
  }
  // Die Betragszeilen waren die Kosten, nicht der Saldo: Der Betrag bleibt der Rechenweg, und der Hinweis sagt, worauf die
  // Aufteilung sich bezieht — sonst stünde die Kostensumme als Betrag da, und die Maske meldete „zu viel verteilt" (#3062)
  if (aufteilung.ausKosten) {
    warnings.push(
      `Abrechnung: die Betragszeilen sind die Kosten von ${betrag(aufwand)}, nicht der Saldo — die Differenz von ${betrag(Math.abs(gross))} ist im Verhältnis der Kosten auf die Steuersätze verteilt`,
    );
  }
  // Ohne Zahlungen im Dokument ist nichts doppelt gebucht: dann bleibt es bei den Kosten, ohne Hinweis zur Differenz.
  // Der Hinweis ersetzt keinen Vorschlag — ob Haben den Differenzbeleg anbietet, ist offen (#3005)
  if (gezahlt > 0) {
    // Das Wort richtet sich am gebuchten Betrag aus, nicht an der Differenz: bei einem Storno kehrt die Richtung um, und
    // ein Guthaben neben einem positiven Beleg widerspräche dem Ergebnis (#3062)
    warnings.push(
      `Abrechnung: ${betrag(aufwand)} Aufwand und ${betrag(gezahlt)} Zahlungen ergeben ${storno ? "als Storno " : ""}${gross < 0 ? "ein Guthaben" : "eine Nachzahlung"} von ${betrag(Math.abs(differenz))} — der Beleg trägt nur die Differenz von ${betrag(gross)}. Die Vorauszahlungen bucht Haben bei der Zahlung; sind sie bei dir noch nicht gebucht, buche zuerst sie.`,
    );
  }
  // Der Saldo trägt das Vorzeichen des gebuchten Betrags, nicht das gedruckte: Ein Guthaben steht auf dem Beleg ohne
  // Minus, im Merker aber negativ, damit die Richtung das Speichern übersteht — die Maske schreibt `betrag` mit dem
  // Eingabewert um (#3212). Aufwand und Zahlungen bleiben ohne Vorzeichen wie gedruckt; den Storno trägt `betrag`.
  const saldoImMerker = saldo === null ? null : gross < 0 ? -saldo : saldo;
  // Nach dem Rechenweg oben ist keine Zahlung mehr null; `zahlungen` kommt fertig aus `weg`, damit die Einheit am Typ bleibt
  const merker: AbrechnungMerker = { aufwand, zahlungen, saldo: saldoImMerker, kostensumme: aufwand, betrag: gross };
  return { amounts: aufteilung.amounts, gross, richtung: gross < 0 ? -1 : 1, merker };
}

/**
 * Die Beträge je Steuersatz, die ein Abrechnungsbeleg bucht (#3005): die Differenz, im Verhältnis der Nettokostenpositionen
 * auf deren Sätze geteilt. Die Positionen selbst tragen die Aufstellung der Kosten und werden nicht gebucht; `null` heißt,
 * die Differenz lässt sich auf diese Sätze nicht aufteilen.
 */
export function abrechnungBetraege(kosten: readonly Betragszeile[], merker: AbrechnungMerker): Betragszeile[] | null {
  const summe = kosten.reduce<Cents>((total, a) => total + a.net + a.tax, 0);
  const aufwand = Math.abs(summe);
  // Ohne Kostenzeile gibt es keinen Verteilschlüssel; `abrechnungAmounts` nimmt dann die Differenz aus den Betragszeilen
  const aufteilung = alsBetraege(kosten, merker.betrag, aufwand === 0 ? merker.aufwand : aufwand);
  return aufteilung?.amounts ?? null;
}

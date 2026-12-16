import { bruttoAnteile, bruttoAnteileNachBetrag } from "./beleg-anteile.ts";
import { PRIVATENTNAHME } from "./kontenplan.ts";
import { roundHalfAwayFromZero, type BasisPoints, type Cents, type Prozent } from "./money.ts";
import { flaechenSatz, type Allocation } from "./privatanteil-flaeche.ts";
import { privatanteilInProzent } from "./privatanteile.ts";
import type { TaxShare } from "./steueranteile.ts";

/*
 * Privatanteil einer Abrechnung über einen Zeitraum (#3005, docs/adr/abrechnung-privatanteil.md): Der Betrag des Belegs
 * bleibt der Saldo, und die Entnahme ist der gemeinsame Anteil an der Differenz, je Steuersatz einmal gerundet (#3035).
 * Die Vorauszahlungen tragen ihren privaten Teil schon auf ihren eigenen Belegen (#2875); die Entnahme von der
 * Kostensumme zu nehmen zöge ihn ein zweites Mal ab. Tragen die Positionen verschiedene Anteile, hält Buchen an.
 */

/** Eine Position einer Abrechnung, soweit der Privatanteil sie braucht (#3005) */
export interface Abrechnungsposition {
  category: string | null;
  taxRate: BasisPoints;
  net: Cents;
  tax: Cents;
  parentId?: number | null;
  allocation?: Allocation | null;
}

/** Ob eine Position eine Entnahme ist */
const istEntnahme = (p: Pick<Abrechnungsposition, "category">) => p.category === PRIVATENTNAHME;

/**
 * Meldung, wenn die Kostenpositionen einer Abrechnung verschiedene Privatanteile tragen. Dann hält Buchen an wie bei
 * mehreren Kategorien: Der Anteil gilt für die Differenz dieser Position; verschiedene Anteile ließen sich nicht in einer
 * Entnahme je Steuersatz zusammenfassen.
 */
export const ABRECHNUNG_VERSCHIEDENE_ANTEILE =
  "Bei einer Abrechnung gilt ein Privatanteil für die Differenz; die Positionen tragen verschiedene. Lege für jeden Anteil einen Beleg an";

type NettoSteuer = { net: Cents; tax: Cents };

/** Der Privatanteil einer Kostenposition als Bruch (Zähler/Nenner) mit höchstens zwei Prozentstellen, wenn möglich */
interface Anteileinheit {
  taxRate: BasisPoints;
  /** Die ganze Kostenposition: betrieblicher Teil und Entnahme zusammen */
  gesamt: NettoSteuer;
  /** Der private Teil der Position (ihre Entnahme; eine ganz private Position ist mit sich selbst privat) */
  privat: NettoSteuer;
  prozent: Prozent | null;
  /** Brutto der Position und ihres privaten Teils, wenn kein Prozentsatz passt (B2 über das Verhältnis) */
  gesamtBrutto: Cents;
  privatBrutto: Cents;
  zaehler: bigint;
  nenner: bigint;
}

const ggt = (a: bigint, b: bigint): bigint => (b === 0n ? a : ggt(b, a % b));

/** Einen Bruch kürzen und positiv machen; ein Anteil liegt zwischen 0 und 1 */
function bruch(zaehler: bigint, nenner: bigint): { zaehler: bigint; nenner: bigint } {
  if (nenner === 0n) return { zaehler: 0n, nenner: 1n };
  const a = zaehler < 0n ? -zaehler : zaehler;
  const b = nenner < 0n ? -nenner : nenner;
  const x = ggt(a, b);
  const teiler = x === 0n ? 1n : x;
  return { zaehler: a / teiler, nenner: b / teiler };
}

/**
 * Der Privatanteil einer Position als Prozent mit höchstens zwei Stellen, der die gespeicherten Beträge genau ergibt
 * (bruttoAnteile, B2). Gibt es keinen solchen Satz — eine als Betrag eingegebene Entnahme etwa —, bleibt null; der
 * Anteil zählt dann als ihr Verhältnis vom Brutto.
 */
function anteilProzent(gesamt: NettoSteuer, privat: NettoSteuer): Prozent | null {
  if (privat.net === 0 && privat.tax === 0) return 0;
  if (privat.net === gesamt.net && privat.tax === gesamt.tax) return 100;
  const ganz = privatanteilInProzent(gesamt, privat);
  if (ganz !== null) return ganz;
  const gesamtBrutto = gesamt.net + gesamt.tax;
  if (gesamtBrutto === 0) return null;
  const roh = roundHalfAwayFromZero((Math.abs(privat.net + privat.tax) * 10_000) / Math.abs(gesamtBrutto));
  for (const h of [roh, roh - 1, roh + 1, roh - 2, roh + 2]) {
    if (h <= 0 || h >= 10_000) continue;
    const teile = bruttoAnteile(gesamt, h / 100).private;
    if (teile.net === privat.net && teile.tax === privat.tax) return h / 100;
  }
  return null;
}

/** Die Kostenpositionen einer Abrechnung samt ihrer Entnahmen; eine Entnahme mit Verweis gehört zu ihrer Position */
function abrechnungEinheiten(positionen: readonly Abrechnungsposition[]): Anteileinheit[] {
  const elternVon = new Map<number, number>();
  const kindVon = new Map<number, number>();
  positionen.forEach((p, i) => {
    if (!istEntnahme(p) || p.parentId == null) return;
    const eltern = p.parentId - 1;
    const ausgang = positionen[eltern];
    if (!ausgang || istEntnahme(ausgang) || ausgang.taxRate !== p.taxRate || elternVon.has(eltern)) return;
    elternVon.set(eltern, i);
    kindVon.set(i, eltern);
  });
  const einheiten: Anteileinheit[] = [];
  const anlegen = (taxRate: BasisPoints, gesamt: NettoSteuer, privat: NettoSteuer, allocation: Abrechnungsposition["allocation"]) => {
    const prozent = allocation ? flaechenSatz(allocation).privat : anteilProzent(gesamt, privat);
    const gesamtBrutto = gesamt.net + gesamt.tax;
    const privatBrutto = privat.net + privat.tax;
    const anteil = prozent !== null ? bruch(BigInt(Math.round(prozent * 100)), 10_000n) : bruch(BigInt(Math.abs(privatBrutto)), BigInt(Math.abs(gesamtBrutto)));
    einheiten.push({ taxRate, gesamt, privat, prozent, gesamtBrutto, privatBrutto, ...anteil });
  };
  positionen.forEach((p, i) => {
    if (kindVon.has(i)) return;
    if (istEntnahme(p)) {
      // Eine ganz private Position: all ihr Betrag ist Entnahme
      const eigen = { net: p.net, tax: p.tax };
      anlegen(p.taxRate, eigen, eigen, p.allocation);
      return;
    }
    const kindIndex = elternVon.get(i);
    const kind = kindIndex === undefined ? null : positionen[kindIndex]!;
    const privat = kind ? { net: kind.net, tax: kind.tax } : { net: 0, tax: 0 };
    anlegen(p.taxRate, { net: p.net + privat.net, tax: p.tax + privat.tax }, privat, kind?.allocation);
  });
  return einheiten;
}

function anteilMal(teil: NettoSteuer, einheit: Anteileinheit): NettoSteuer {
  if (einheit.prozent !== null) return bruttoAnteile(teil, einheit.prozent).private;
  return bruttoAnteileNachBetrag(teil, einheit.privatBrutto, einheit.gesamtBrutto).private;
}

export type AbrechnungPrivat = { verschieden: true } | { verschieden: false; privatteil: TaxShare[] };

/**
 * Der Privatanteil einer Abrechnung über einen Zeitraum (#3005): Die Entnahme ist der gemeinsame Anteil an der Differenz,
 * je Steuersatz einmal aus der Summe gerundet und nicht je Position verteilt (#3035, docs/adr/privatanteil-rundung.md).
 * Die Vorauszahlungen tragen ihren privaten Teil schon auf ihren eigenen Belegen; die Entnahme von der Kostensumme zu
 * nehmen zöge ihn ein zweites Mal ab. Bei einem Guthaben wird die Entnahme negativ. Haben die Positionen verschiedene
 * Anteile, hält Buchen an (`verschieden: true`); die Entnahme ließe sich dann nicht in eine Zeile je Satz fassen.
 */
export function abrechnungPrivatteil(
  amounts: readonly { taxRate: BasisPoints; net: Cents; tax: Cents }[],
  positionen: readonly Abrechnungsposition[],
): AbrechnungPrivat {
  const einheiten = abrechnungEinheiten(positionen);
  const erste = einheiten[0];
  if (!erste) return { verschieden: false, privatteil: [] };
  if (einheiten.some((e) => e.zaehler !== erste.zaehler || e.nenner !== erste.nenner)) return { verschieden: true };
  const privat = new Map<BasisPoints, NettoSteuer>();
  for (const zeile of amounts) {
    const anteil = anteilMal({ net: zeile.net, tax: zeile.tax }, erste);
    if (anteil.net !== 0 || anteil.tax !== 0) privat.set(zeile.taxRate, anteil);
  }
  const privatteil: TaxShare[] = [...privat.entries()].sort(([a], [b]) => b - a).map(([rate, t]) => ({ rate, base: t.net, tax: t.tax }));
  return { verschieden: false, privatteil };
}

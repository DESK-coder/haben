import { discountedLineAmount, discountFromColumns } from "@haben/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import { schema, type Db, type Tx } from "../../db/index.ts";
import { cancelledIds } from "./cancelled-invoices.ts";

/*
 * Mengen, die festgeschriebene Korrekturen an Rechnungen zur Auftragsbestätigung zurücknehmen (#3845). Eine Korrekturzeile
 * nimmt nur dann Menge zurück, wenn sie je Einheit denselben Betrag nach Positions- und Gesamtrabatt zurücknimmt, den die
 * Rechnung berechnet hat. Jeder andere Betrag mindert den Preis, nicht die Menge. Verglichen wird der Betrag und nicht
 * Einzelpreis und Rabattfelder, weil Haben bei einer Positionsauswahl einen Gesamtrabatt in die Positionen legen kann.
 * Gerechnet wird netto oder brutto wie der Beleg: Ein fester Rabatt steht in diesem Preismodus, das Zeilennetto nicht.
 * Berechnet dieselbe Korrektur die Position unter gleicher Bezeichnung und Einheit neu (zurück und neu dazu), ist das eine
 * Preiskorrektur; zurückgenommen ist dann nur, was nicht neu berechnet wird.
 */

/** Rundung von Zeilennetto und Rabattanteil, in Cent */
const RUNDUNG = 2;

type Beleg = { id: string; correctsId: string | null; discountPercent: number | null; discountAmount: number | null };
type Zeile = {
  invoiceId: string;
  confirmationPosition: number | null;
  description: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  discountPercent: number | null;
  discountAmount: number | null;
  /** Abzug eines Abschlags: zählt nicht zur Grundlage des Gesamtrabatts */
  deductionOf: string | null;
};

/** Zeilenbetrag nach Positionsrabatt im Preismodus des Belegs */
const betrag = (z: Zeile) =>
  discountedLineAmount({ quantity: z.quantity, unitPrice: z.unitPrice, discount: discountFromColumns(z.discountPercent, z.discountAmount) });

interface Mengenaenderung {
  invoiceId: string;
  position: number;
  /** in Tausendsteln, negativ = zurückgenommen */
  quantity: number;
}

/** Anteil, den der Gesamtrabatt des Belegs von jeder Zeile übrig lässt; `zeilen` sind seine Grundlage */
function nachGesamtrabatt(beleg: Beleg, zeilen: Zeile[]): number {
  if (beleg.discountPercent !== null) return 1 - beleg.discountPercent / 10_000;
  const summe = zeilen.filter((z) => !z.deductionOf).reduce((sum, z) => sum + betrag(z), 0);
  return beleg.discountAmount !== null && summe !== 0 ? 1 - Math.abs(beleg.discountAmount / summe) : 1;
}

const vorzeichen = (z: Zeile) => Math.sign(z.quantity * z.unitPrice);

/** Von Hand ergänzt und berechnet: eine Zeile einer Korrektur, die nichts zurücknimmt */
const istNeu = (z: Zeile) => z.confirmationPosition === null && !z.deductionOf && vorzeichen(z) > 0;

/** Was von einer Rücknahme bleibt, nachdem gleich benannte neue Zeilen derselben Korrektur sie ersetzt haben; verbraucht `neu` */
function ohneNeuBerechnetes(zeile: Zeile, neu: Zeile[]): number {
  return neu
    .filter((e) => e.description === zeile.description && e.unit === zeile.unit && vorzeichen(zeile) < 0)
    .reduce((rest, ersatz) => {
      const verrechnet = Math.min(rest, Math.abs(ersatz.quantity));
      ersatz.quantity -= Math.sign(ersatz.quantity) * verrechnet;
      return rest - verrechnet;
    }, Math.abs(zeile.quantity));
}

/** Änderung je Rechnung und Position aus den Zeilen der Rechnungen und ihrer Korrekturen */
function mengenaenderungen(rechnungen: Beleg[], korrekturen: Beleg[], zeilen: Zeile[]): Mengenaenderung[] {
  return korrekturen.flatMap((korrektur) => {
    const rechnung = rechnungen.find((r) => r.id === korrektur.correctsId)!;
    const eigene = zeilen.filter((z) => z.invoiceId === korrektur.id);
    const vorher = nachGesamtrabatt(
      rechnung,
      zeilen.filter((z) => z.invoiceId === rechnung.id),
    );
    const nachher = nachGesamtrabatt(
      korrektur,
      eigene.filter((z) => !istNeu(z)),
    );
    const neu = eigene.filter(istNeu).map((z) => ({ ...z }));
    // Neue Zeilen ersetzen zuerst, was ohne Bezug zur Bestätigung zurückgenommen wird
    for (const frei of eigene.filter((z) => z.confirmationPosition === null)) ohneNeuBerechnetes(frei, neu);
    return eigene.flatMap((zeile) => {
      const berechnet = zeilen.find(
        (o) =>
          o.invoiceId === rechnung.id &&
          o.confirmationPosition === zeile.confirmationPosition &&
          Math.abs(Math.abs(betrag(zeile) * nachher) - Math.abs(((betrag(o) * vorher) / o.quantity) * zeile.quantity)) <= RUNDUNG,
      );
      if (zeile.confirmationPosition === null || !berechnet) return [];
      const gleichesVorzeichen = vorzeichen(zeile) * vorzeichen(berechnet) > 0;
      const quantity = gleichesVorzeichen ? Math.abs(zeile.quantity) : -ohneNeuBerechnetes(zeile, neu);
      return [{ invoiceId: rechnung.id, position: zeile.confirmationPosition, quantity }];
    });
  });
}

export async function correctedQuantities(q: Db | Tx, confirmationId: string): Promise<Mengenaenderung[]> {
  const inv = schema.invoices;
  const l = schema.invoiceLines;
  const beleg = { id: inv.id, correctsId: inv.correctsId, discountPercent: inv.discountPercent, discountAmount: inv.discountAmount };
  const rechnungen = await q
    .select(beleg)
    .from(inv)
    .where(and(eq(inv.orderConfirmationId, confirmationId), eq(inv.kind, "rechnung")));
  if (rechnungen.length === 0) return [];
  const ids = rechnungen.map((r) => r.id);
  const korrekturen = await q
    .select(beleg)
    .from(inv)
    .where(and(inArray(inv.correctsId, ids), eq(inv.kind, "korrektur"), eq(inv.status, "final"), sql`${inv.id} not in (${cancelledIds})`));
  if (korrekturen.length === 0) return [];
  const zeilen = await q
    .select({
      invoiceId: l.invoiceId,
      confirmationPosition: l.confirmationPosition,
      description: l.description,
      unit: l.unit,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      discountPercent: l.discountPercent,
      discountAmount: l.discountAmount,
      deductionOf: l.deductionOf,
    })
    .from(l)
    .where(inArray(l.invoiceId, [...ids, ...korrekturen.map((k) => k.id)]));
  return mengenaenderungen(rechnungen, korrekturen, zeilen);
}

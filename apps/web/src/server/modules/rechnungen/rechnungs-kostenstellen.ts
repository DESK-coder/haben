import {
  discountFromColumns,
  documentDiscountShare,
  schlussErloesPositionen,
  type DocumentDiscountShare,
  type Erloeswaehrung,
  type InvoiceRevenuePosition,
  type InvoiceTotals,
} from "@haben/core";
import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import { schema, type Db, type Tx } from "../../db/index.ts";
import { prepareCostCenterCodes, type CostCenterAssignment } from "../kostenstellen/index.ts";
import type { DraftInput, LineInput } from "./draft-schema.ts";
import { erloesKennung, erloesPositionen, fruehereVerteilung, gebuchteErloese, stornoWieGebucht } from "./erloese-wie-gebucht.ts";
import { InvoiceError } from "./invoice-error.ts";
import { invoiceDocumentTotals, invoiceDocumentTotalsById, invoiceTotalsById } from "./invoice-taxes.ts";
import type { CorrectionRecalculation } from "./korrektur-neuberechnung.ts";
import type { Invoice, InvoiceLine } from "./invoices.ts";

const zeilen = schema.invoiceLines;

/** Die Kennung und Dimension sind unveränderlich. Archivierte Zuordnungen bleiben buchbar. */
export async function kostenstellenErloesPositionen(
  tx: Db | Tx,
  positionen: readonly (Pick<InvoiceLine, "taxRate" | "net"> & Partial<Pick<InvoiceLine, "deductionOf">> & CostCenterAssignment)[],
  discount?: DocumentDiscountShare,
  neueNettos?: readonly number[],
): Promise<InvoiceRevenuePosition[] | undefined> {
  if (!positionen.some(({ kost1Id, kost2Id }) => kost1Id || kost2Id)) return;
  const codes = await prepareCostCenterCodes(tx, positionen, false);
  return positionen.map((line, i) => ({
    taxRate: line.taxRate,
    net: neueNettos?.[i] ?? line.net,
    deductionOf: line.deductionOf,
    discount,
    ...codes(line, { allowArchived: true }),
  }));
}

const belegrabatt = (beleg: Invoice, lines: readonly InvoiceLine[]) =>
  documentDiscountShare(
    lines.map((line) => ({ ...line, discount: discountFromColumns(line.discountPercent, line.discountAmount) })),
    discountFromColumns(beleg.discountPercent, beleg.discountAmount),
  );

export async function kostenstellenFuerBuchung(
  tx: Tx,
  invoice: Invoice,
  lines: readonly InvoiceLine[],
  totals: InvoiceTotals,
  replacement: Invoice | null | undefined,
  corrects: Invoice | undefined,
  recalculated: CorrectionRecalculation | null,
) {
  const rabatt = belegrabatt(invoice, lines);
  const positionen = await kostenstellenErloesPositionen(tx, lines, rabatt, recalculated?.lineNets);
  const waehrung =
    positionen && invoice.currency !== "EUR" && invoice.exchangeRate
      ? { kurs: invoice.exchangeRate, original: (recalculated?.documentTotals ?? (await invoiceDocumentTotals(invoice.id, tx))).taxes }
      : undefined;
  const [ersetzt] = replacement
    ? [replacement]
    : invoice.variant === "schluss" && invoice.replacesInvoiceId
      ? await tx.select().from(schema.invoices).where(eq(schema.invoices.id, invoice.replacesInvoiceId))
      : [];
  if (ersetzt) await pruefeErsatzKostenstellen(tx, ersetzt, positionen, totals, waehrung);
  if (!positionen) return { positionen, waehrung };
  const storniert = invoice.kind === "storno" ? corrects : undefined;
  const schluss = (storniert ?? invoice).variant === "schluss" && invoice.kind !== "korrektur";
  // Verteile die Abschläge mit dem Vorzeichen der ursprünglichen Schlussrechnung. Erst den Rest wieder negieren.
  const gebucht = async (teile: InvoiceRevenuePosition[]) =>
    schluss ? schlussrest(tx, teile, waehrung?.original ?? totals.taxes, storniert ? -1 : 1, Boolean(waehrung)) : teile;
  const heute = await gebucht(positionen);
  if (!storniert || !rabatt) return { positionen: heute, waehrung };
  const frueher = await gebucht(fruehereVerteilung(positionen));
  return { positionen: await stornoWieGebucht(tx, storniert.id, { heute, frueher }, totals.taxes, waehrung), waehrung };
}

async function schlussrest(tx: Tx, positionen: InvoiceRevenuePosition[], steuern: InvoiceTotals["taxes"], vorzeichen: 1 | -1, fremdwaehrung: boolean) {
  const ursprungspositionen = positionen.map((line) => ({ ...line, net: vorzeichen * line.net }));
  const taxes = steuern.map((tax) => ({ ...tax, base: vorzeichen * tax.base, tax: vorzeichen * tax.tax }));
  const rest = (await schlussKostenstellen(tx, ursprungspositionen, { taxes }, fremdwaehrung)).get(null)!;
  return rest.map((line) => ({ ...line, net: vorzeichen * line.net }));
}

export async function schlussKostenstellen(
  q: Db | Tx,
  positionen: readonly InvoiceRevenuePosition[],
  summen: Pick<InvoiceTotals, "taxes">,
  fremdwaehrung = false,
) {
  const ids = [...new Set(positionen.flatMap((zeile) => (zeile.deductionOf ? [zeile.deductionOf] : [])))];
  const abgeschlagen = fremdwaehrung ? await invoiceDocumentTotalsById(ids, q) : await invoiceTotalsById(ids, q);
  const abzuege = new Map(ids.map((id) => [id, abgeschlagen.get(id)!.taxes] as const));
  return schlussErloesPositionen(positionen, summen.taxes, abzuege);
}

/**
 * Kostenstellenanteile einer abgezogenen Anzahlung aus ihrer Schlussrechnung, immer in EUR für die Bilanzauflösung.
 * Bei Fremdwährung wird erst in der Belegwährung aufgeteilt (ohne die Kursdifferenz als Rabatt zu verzerren) und
 * danach über die Euro-Summen der Anzahlung umgerechnet.
 */
export async function schlussAbschlagKostenstellen(q: Db | Tx, schlussrechnung: Invoice, abschlag: Invoice): Promise<InvoiceRevenuePosition[] | undefined> {
  const summen = (await invoiceTotalsById([schlussrechnung.id], q)).get(schlussrechnung.id)!;
  const daten = await rechnungskostenstellenAusBestand(q, schlussrechnung, summen);
  if (!daten) return;
  const abzug = (
    await schlussKostenstellen(q, daten.positionen, daten.waehrung ? { taxes: daten.waehrung.original } : daten.summen, Boolean(daten.waehrung))
  ).get(abschlag.id);
  if (!abzug || !daten.waehrung) return abzug;
  const abschlagEur = (await invoiceTotalsById([abschlag.id], q)).get(abschlag.id)!;
  const abschlagOriginal = await invoiceDocumentTotals(abschlag.id, q);
  return erloesPositionen(abzug, abschlagEur.taxes, { kurs: abschlag.exchangeRate ?? daten.waehrung.kurs, original: abschlagOriginal.taxes });
}

/** `neu`: Positionen eines Belegs, der noch nicht gespeichert ist (Buchungsvorschau, #3743) */
export async function rechnungskostenstellenAusBestand(q: Db | Tx, rechnung: Invoice, summen: InvoiceTotals, neu?: InvoiceLine[]) {
  const positionen = neu ?? (await q.select().from(zeilen).where(eq(zeilen.invoiceId, rechnung.id)).orderBy(asc(zeilen.position)));
  const zugeordnet = await kostenstellenErloesPositionen(q, positionen, belegrabatt(rechnung, positionen));
  if (!zugeordnet) return;
  const waehrung =
    rechnung.currency !== "EUR" && rechnung.exchangeRate
      ? { kurs: rechnung.exchangeRate, original: (await invoiceDocumentTotals(rechnung.id, q)).taxes }
      : undefined;
  return { positionen: zugeordnet, summen, waehrung };
}

export async function nettoErloesPositionen(
  q: Db | Tx,
  rechnung: Invoice,
  summen: InvoiceTotals,
  neu?: InvoiceLine[],
  verteilung = (positionen: InvoiceRevenuePosition[]) => positionen,
): Promise<InvoiceRevenuePosition[] | undefined> {
  const daten = await rechnungskostenstellenAusBestand(q, rechnung, summen, neu);
  return daten && erloesPositionen(verteilung(daten.positionen), summen.taxes, daten.waehrung);
}

/**
 * Erlöse je Kostenstelle für jeden Beleg einer Kette mit eigener Erlösabgrenzung (advance-vat-plan.ts), wie sie gebucht
 * sind: Ihr Plan bucht nur die Differenz zum bisherigen Stand. Alle Buchungen der Kette hängen am Original; jede trägt
 * die Erlöse genau eines Belegs. `neu`: der noch nicht gespeicherte Beleg der Buchungsvorschau.
 */
export async function kettenErloese(
  q: Db | Tx,
  originalId: string,
  belege: readonly Invoice[],
  totals: ReadonlyMap<string, InvoiceTotals>,
  neu?: { invoice: Invoice; lines: InvoiceLine[] },
): Promise<Map<string, InvoiceRevenuePosition[]>> {
  const ergebnis = new Map<string, InvoiceRevenuePosition[]>();
  const abweichend = new Map<string, InvoiceRevenuePosition[]>();
  for (const beleg of belege) {
    const summen = totals.get(beleg.id)!;
    const lines = neu?.invoice.id === beleg.id ? neu.lines : undefined;
    const heute = await nettoErloesPositionen(q, beleg, summen, lines);
    if (!heute) continue;
    ergebnis.set(beleg.id, heute);
    if (beleg.discountPercent === null && beleg.discountAmount === null) continue;
    const frueher = (await nettoErloesPositionen(q, beleg, summen, lines, fruehereVerteilung))!;
    if (erloesKennung(heute) !== erloesKennung(frueher)) abweichend.set(beleg.id, frueher);
  }
  if (!abweichend.size) return ergebnis;
  const buchungen = await gebuchteErloese(q, originalId);
  /**
   * Jede Buchung gehört zu einem Beleg. Auch wer nur eine Verteilung kennt, nimmt seine heraus: Sonst gälte sie als
   * frühere Buchung einer späteren Korrektur, deren Beträge ihr zufällig gleichen.
   */
  const istWieFrueherGebucht = (heute: InvoiceRevenuePosition[], frueher: InvoiceRevenuePosition[] | undefined) => {
    const [heutige, fruehere] = [heute, frueher].map((erloese) => erloese && erloesKennung(erloese));
    const i = buchungen.findIndex((buchung) => buchung === heutige || buchung === fruehere);
    return i !== -1 && buchungen.splice(i, 1)[0] === fruehere;
  };
  const wieFrueher = new Set<string>();
  for (const { id, kind, correctsId } of belege.toSorted((a, b) => Number(a.lockedAt ?? Infinity) - Number(b.lockedAt ?? Infinity))) {
    const heute = ergebnis.get(id);
    const frueher = abweichend.get(id);
    if (!heute || !(kind === "storno" ? wieFrueher.has(correctsId!) : istWieFrueherGebucht(heute, frueher)) || !frueher) continue;
    wieFrueher.add(id);
    ergebnis.set(id, frueher);
  }
  return ergebnis;
}

export async function hatRechnungskostenstellen(tx: Tx, rechnungId: string): Promise<boolean> {
  const [zuordnung] = await tx
    .select({ id: zeilen.id })
    .from(zeilen)
    .where(and(eq(zeilen.invoiceId, rechnungId), or(isNotNull(zeilen.kost1Id), isNotNull(zeilen.kost2Id))))
    .limit(1);
  return Boolean(zuordnung);
}

/** Die Buchung eines reinen Belegaustauschs stellt den aufgehobenen Erlös wieder her. */
export async function pruefeErsatzKostenstellen(
  tx: Tx,
  original: Invoice,
  positionen: readonly InvoiceRevenuePosition[] | undefined,
  summen: InvoiceTotals,
  waehrung?: Erloeswaehrung,
): Promise<void> {
  const alt = await tx.select().from(zeilen).where(eq(zeilen.invoiceId, original.id)).orderBy(asc(zeilen.position));
  const altePositionen = await kostenstellenErloesPositionen(tx, alt, belegrabatt(original, alt));
  if (!altePositionen && !positionen) return;
  const originalSummen = (await invoiceTotalsById([original.id], tx)).get(original.id)!;
  const altWaehrung =
    original.currency !== "EUR" && original.exchangeRate
      ? { kurs: original.exchangeRate, original: (await invoiceDocumentTotals(original.id, tx)).taxes }
      : undefined;
  if (zugeordneteErloese(altePositionen, originalSummen, altWaehrung) !== zugeordneteErloese(positionen, summen, waehrung)) {
    throw new InvoiceError("Die Erlöse je Kostenstelle müssen beim Rechnungsaustausch unverändert bleiben.");
  }
}

/** Nach heutiger und früherer Verteilung: Das Original kann noch wie früher gebucht sein, und der Ersatz übernimmt seine Buchung. */
function zugeordneteErloese(positionen: readonly InvoiceRevenuePosition[] | undefined, summen: InvoiceTotals, waehrung?: Erloeswaehrung): string {
  const verteilungen = positionen ? [positionen, fruehereVerteilung(positionen)] : [];
  const anteile = verteilungen.flatMap((verteilung, i) =>
    erloesPositionen(verteilung, summen.taxes, waehrung).flatMap(({ taxRate, net, kost1, kost2 }) =>
      kost1 || kost2 ? [JSON.stringify([i, taxRate, kost1 ?? null, kost2 ?? null, net])] : [],
    ),
  );
  return JSON.stringify(anteile.sort());
}

/** Bereits gewählte Kostenstellen bleiben auch nach ihrer Archivierung an der Rechnung oder ihrer Korrektur. */
async function pruefeRechnungskostenstellen(
  tx: Tx,
  positionen: readonly CostCenterAssignment[],
  vorgabe: CostCenterAssignment,
  bisherigeRechnung: string | null,
) {
  const zugeordnet = positionen.filter(({ kost1Id, kost2Id }) => kost1Id || kost2Id);
  if (!zugeordnet.length && !vorgabe.kost1Id && !vorgabe.kost2Id) return;
  const bisher = bisherigeRechnung
    ? await tx.select({ kost1Id: zeilen.kost1Id, kost2Id: zeilen.kost2Id }).from(zeilen).where(eq(zeilen.invoiceId, bisherigeRechnung))
    : [];
  const [alteVorgabe] = bisherigeRechnung
    ? await tx
        .select({ kost1Id: schema.invoices.defaultKost1Id, kost2Id: schema.invoices.defaultKost2Id })
        .from(schema.invoices)
        .where(eq(schema.invoices.id, bisherigeRechnung))
    : [];
  const alteKost1 = new Set(bisher.map(({ kost1Id }) => kost1Id));
  const alteKost2 = new Set(bisher.map(({ kost2Id }) => kost2Id));
  const codes = await prepareCostCenterCodes(tx, [...zugeordnet, vorgabe]);
  codes(vorgabe, { previous: alteVorgabe });
  for (const zeile of zugeordnet) {
    const { kost1Id, kost2Id } = zeile;
    codes(zeile, {
      previous: { kost1Id: alteKost1.has(kost1Id ?? null) ? kost1Id : null, kost2Id: alteKost2.has(kost2Id ?? null) ? kost2Id : null },
    });
  }
}

export async function positionenMitVorgabe(tx: Tx, { lines, defaultKost1Id, defaultKost2Id }: DraftInput): Promise<LineInput[]> {
  if (!defaultKost1Id && !defaultKost2Id) return lines;
  const ids = [defaultKost1Id, defaultKost2Id, ...lines.flatMap(({ kost1Id, kost2Id }) => [kost1Id, kost2Id])].filter((id): id is string => id != null);
  const t = schema.costCenters;
  // Dieselbe Sperrreihenfolge wie bei der folgenden Prüfung schützt die Wahl vor paralleler Archivierung.
  const kostenstellen = await tx.select({ id: t.id, archivedAt: t.archivedAt }).from(t).where(inArray(t.id, ids)).orderBy(asc(t.id)).for("share");
  const aktiv = (vorgabe: string | null | undefined) => (kostenstellen.some(({ id, archivedAt }) => id === vorgabe && !archivedAt) ? vorgabe : null);
  const kost1 = aktiv(defaultKost1Id);
  const kost2 = aktiv(defaultKost2Id);
  return lines.map((line) => ({
    ...line,
    kost1Id: line.kost1Id === undefined ? kost1 : line.kost1Id,
    kost2Id: line.kost2Id === undefined ? kost2 : line.kost2Id,
  }));
}

export async function pruefeKostenstellenDesEntwurfs(tx: Tx, input: DraftInput, lines: LineInput[], bisher: string | null) {
  const { defaultKost1Id, defaultKost2Id, variant, advanceType } = input;
  const vorgabe = { kost1Id: defaultKost1Id, kost2Id: defaultKost2Id };
  if (variant === "abschlag" && advanceType !== "teilleistung" && [...lines, vorgabe].some(({ kost1Id, kost2Id }) => kost1Id || kost2Id)) {
    throw new InvoiceError("Kostenstellen für eine Anzahlung ordnest du den Leistungspositionen der Schlussrechnung zu.");
  }
  await pruefeRechnungskostenstellen(tx, lines, vorgabe, bisher);
}

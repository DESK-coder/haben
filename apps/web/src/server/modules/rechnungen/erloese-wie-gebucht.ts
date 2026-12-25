import {
  ACCOUNTS,
  invoiceRevenueShares,
  istAnlagenabgangKonto,
  istRechnungsErloesKonto,
  type Erloeswaehrung,
  type InvoiceRevenuePosition,
  type InvoiceTotals,
  type Kontenrahmen,
} from "@haben/core";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/index.ts";

/*
 * Früher verteilte Haben den Gesamtrabatt allein nach der Summe der Positionen eines Satzes. Heben die sich auf, trugen die
 * Kostenstellen den Erlös vor Rabatt. Was so gebucht ist, bleibt; ein Storno nimmt genau diese Beträge zurück. Wie ein
 * Beleg gebucht ist, steht nur im Journal.
 */

/** Dieselben Positionen, verteilt wie früher */
export const fruehereVerteilung = (positionen: readonly InvoiceRevenuePosition[]): InvoiceRevenuePosition[] =>
  positionen.map(({ discount: _, ...position }) => position);

type Erloeszeile = { kost1?: string | null; kost2?: string | null; betrag: number };

const kennung = (zeilen: Erloeszeile[]) =>
  zeilen
    .map(({ kost1, kost2, betrag }) => JSON.stringify([kost1 ?? null, kost2 ?? null, betrag]))
    .sort()
    .join();

/** Vergleichbar mit `gebuchteErloese`; für ein Storno mit umgekehrtem Vorzeichen */
export const erloesKennung = (positionen: readonly InvoiceRevenuePosition[], vorzeichen: 1 | -1 = 1) =>
  kennung(positionen.map(({ kost1, kost2, net }) => ({ kost1, kost2, betrag: vorzeichen * net })));

/** Jedes Konto, auf das invoicePosting einen Erlös bucht; nicht steuerbare stehen auf dem für Schadenersatz */
const istErloeskonto = (kontenrahmen: Kontenrahmen, konto: string) =>
  istRechnungsErloesKonto(kontenrahmen, konto) || istAnlagenabgangKonto(kontenrahmen, konto) || konto === ACCOUNTS[kontenrahmen].schadenersatz;

/** Die Erlöszeilen jeder einzelnen Buchung zu diesem Beleg, in der Reihenfolge des Buchens */
export async function gebuchteErloese(q: Db | Tx, belegId: string): Promise<string[]> {
  const rows = await q.execute<{ id: string; kontenrahmen: Kontenrahmen; account: string; kost1: string | null; kost2: string | null; betrag: number }>(sql`
    select e.id, e.kontenrahmen, l.account, l.kost1, l.kost2, (l.credit - l.debit)::bigint as betrag
      from journal_entries e join journal_lines l on l.entry_id = e.id
     where e.source_type = 'invoice' and e.source_id = ${belegId} and l.credit <> l.debit
     order by e.created_at, e.id`);
  const erloese = [...rows].filter((r) => istErloeskonto(r.kontenrahmen, r.account));
  const buchungen = [...new Set(erloese.map((r) => r.id))];
  return buchungen.map((id) => kennung(erloese.filter((r) => r.id === id).map((r) => ({ ...r, betrag: Number(r.betrag) }))));
}

/** Netto je Satz und Kostenstelle in Euro, wie die Buchung des Belegs es trägt */
export function erloesPositionen(
  positionen: readonly InvoiceRevenuePosition[],
  taxes: InvoiceTotals["taxes"],
  waehrung?: Erloeswaehrung,
): InvoiceRevenuePosition[] {
  const erloese = invoiceRevenueShares(positionen, taxes, waehrung);
  return [...erloese].flatMap(([taxRate, teile]) => teile.map(({ betrag, ...kostenstellen }) => ({ taxRate, net: betrag, ...kostenstellen })));
}

/** Die Positionen eines Stornos, `frueher` nur, wenn der stornierte Beleg so gebucht ist */
export async function stornoWieGebucht(
  q: Db | Tx,
  storniertId: string,
  { heute, frueher }: { heute: InvoiceRevenuePosition[]; frueher: InvoiceRevenuePosition[] },
  taxes: InvoiceTotals["taxes"],
  waehrung?: Erloeswaehrung,
): Promise<InvoiceRevenuePosition[]> {
  const [neu, alt] = [heute, frueher].map((positionen) => erloesKennung(erloesPositionen(positionen, taxes, waehrung), -1));
  return neu !== alt && (await gebuchteErloese(q, storniertId)).includes(alt!) ? frueher : heute;
}

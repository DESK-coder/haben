import {
  assetCandidates,
  assetKeys,
  type AssetRow,
  type ColumnMapping,
  type CsvTable,
  type DuplicateKey,
  planRows,
  type PlannedRow,
  type RowCandidate,
} from "@haben/import";
import { type Cents, openingDateIssue, wirtschaftsjahrZu } from "@haben/core";
import { gte, max } from "drizzle-orm";
import type { z } from "zod";
import { type Db, schema, type Tx } from "../../db/index.ts";
import { formatDate } from "../../../lib/format.ts";
import { type Company, loadCompany, wirtschaftsjahrDerFirma, wirtschaftsjahrEinstellung } from "../stammdaten/index.ts";
import { elektroIssues } from "./asset-methoden.ts";
import { wertgrenzenPruefer } from "./asset-wertgrenzen.ts";
import { type AssetInput, assetInputSchema, insertAsset } from "./assets.ts";

/*
 * CSV-Import von Anlagen (docs/csv-import.md): Übernahme mit Restbuchwert zum Vortag wie „Anlage übernehmen“. Der
 * Import bucht nichts; die Eröffnungsbuchung entsteht erst mit der ersten AfA-Buchung (bookDepreciation), bis dahin
 * lässt sich jede übernommene Anlage ändern oder löschen.
 */

/**
 * Ein erster Tag in Haben, der kein Monatserster ist, zählte den Monat doppelt; einer in einem Jahr, für das schon AfA
 * gebucht oder das abgeschlossen ist, änderte nachträglich die AfA eines Jahres, dessen EÜR, Bilanz oder Voranmeldungen
 * womöglich schon abgegeben sind. Das lehnt der Import ab; einzelne Nachträge gehen weiter über „Anlage übernehmen“.
 */
export async function assetImportStichtagProblem(q: Db | Tx, stichtag: string): Promise<string | null> {
  const openingIssue = openingDateIssue(stichtag);
  if (openingIssue) return openingIssue;
  // Jahre sind Wirtschaftsjahre wie asset_depreciations.year und year_closings.year (#2880)
  const company = await loadCompany(q);
  const year = wirtschaftsjahrZu(stichtag, wirtschaftsjahrEinstellung(company)).jahr;
  const [booked] = await q.select({ year: max(schema.assetDepreciations.year) }).from(schema.assetDepreciations);
  if (booked?.year && booked.year >= year) {
    const frueheste = formatDate(wirtschaftsjahrDerFirma(company, booked.year + 1).von);
    return `Für ${booked.year} ist die AfA schon gebucht; der erste Tag in Haben muss danach liegen, frühestens am ${frueheste}.`;
  }
  const [closed] = await q
    .select({ year: max(schema.yearClosings.year) })
    .from(schema.yearClosings)
    .where(gte(schema.yearClosings.year, year));
  if (closed?.year) return `Das Jahr ${closed.year} ist abgeschlossen; der erste Tag in Haben muss danach liegen.`;
  return null;
}

export async function planAssetImport(
  q: Db | Tx,
  table: CsvTable,
  mapping: ColumnMapping,
  stichtag: string,
): Promise<PlannedRow<z.output<typeof assetInputSchema>>[]> {
  const candidates = assetCandidates(table, mapping, stichtag);
  // Die Inventarnummer hat bei gleichen Anlagen Vorrang. Die Vorschau zeigt weiter die Reihenfolge der Datei.
  candidates.sort((a, b) => Number(Boolean(b.value?.note)) - Number(Boolean(a.value?.note)));
  return (await planAssetCandidates(q, candidates)).sort((a, b) => a.line - b.line);
}

/**
 * Plan einer Übernahme aus Zeilen, wie sie der CSV-Import oder der Umzug aus sevDesk liest: dieselben Prüfungen wie
 * „Anlage übernehmen“, Dubletten gegen den Bestand. `stockKeys` liest die Merkmale des Bestands, etwa die Kennung aus
 * sevDesk in der Notiz. Beim CSV-Import zählen Bezeichnung, Anschaffung und Kosten, ergänzt um die Notiz.
 */
export async function planAssetCandidates(
  q: Db | Tx,
  rows: readonly RowCandidate<AssetRow>[],
  stockKeys: (stock: readonly StockAsset[]) => DuplicateKey[] = (stock) =>
    stock.flatMap((a) => (a.note.trim() ? [...assetKeys(a), ...assetKeys(a, a.note)] : assetKeys(a))),
): Promise<PlannedRow<z.output<typeof assetInputSchema>>[]> {
  const company = await loadCompany(q);
  const candidates = [];
  const grenzen = wertgrenzenPruefer(q, company);
  for (const row of rows) candidates.push(await planCandidate(company, grenzen, row));
  const stock = await q
    .select({ name: schema.assets.name, acquisitionDate: schema.assets.acquisitionDate, cost: schema.assets.cost, note: schema.assets.note })
    .from(schema.assets);
  return planRows(candidates, stockKeys(stock));
}

/** Eine Zeile mit den Prüfungen aus insertAsset, die die Firma brauchen: sonst scheiterte erst das Übernehmen der ganzen Datei */
async function planCandidate(company: Company, wertgrenzen: ReturnType<typeof wertgrenzenPruefer>, row: RowCandidate<AssetRow>) {
  if (!row.value) return { ...row, value: null };
  // In GmbH und UG keine Staffel nach § 7 Abs. 2a EStG
  const issues = elektroIssues({ method: row.value.method, privateUse: null }, company.rechtsform);
  if (issues.length > 0) return { ...row, value: null, errors: issues };
  const result = assetInputSchema.safeParse({ ...row.value, disposalDate: null, privateUse: null });
  if (!result.success) return { ...row, value: null, errors: result.error.issues.map((i) => i.message) };
  const grenzen = await wertgrenzen(result.data, result.data.cost);
  return grenzen.length > 0 ? { ...row, value: null, errors: grenzen } : { ...row, value: result.data };
}

export interface StockAsset {
  name: string;
  acquisitionDate: string;
  cost: Cents;
  note: string;
}

export async function insertImportedAssets(tx: Tx, assets: readonly AssetInput[]): Promise<number> {
  for (const asset of assets) await insertAsset(tx, asset);
  return assets.length;
}

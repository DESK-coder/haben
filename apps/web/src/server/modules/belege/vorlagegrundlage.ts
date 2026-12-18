import type { Cents } from "@haben/core";
import { and, asc, eq, isNull } from "drizzle-orm";
import { db, schema, type Db, type Tx } from "../../db/index.ts";
import { angekuendigterAbschlagSql, inVorlageSql, vorlagegrundlageSql } from "../../db/vorlagegrundlage.ts";
import { ABLEGEN_GRUND, belegZustand, VORLAGE_BUCHEN_TEXT, VORLAGE_HINWEIS, type BelegZustand } from "../../../lib/belegliste.ts";
import { decimalToCentsGerundet } from "./betrag-lesen.ts";
import { hatGespeichertePositionen } from "./positionen.ts";

export {
  angekuendigterAbschlagSql,
  angekuendigterAbschlagText,
  inVorlageRaw,
  inVorlageSql,
  inVorlageText,
  keinBelegSql,
  keinBelegText,
  vorlagegrundlageSql,
  vorlagegrundlageText,
} from "../../db/vorlagegrundlage.ts";

export { ABLEGEN_GRUND, VORLAGE_BUCHEN_TEXT, VORLAGE_HINWEIS };

/** „In Vorlage übernommen“ für einen Beleg, für die Detailseite (Muster keinBelegLautKi); auch ein Vertrag („Kein Beleg?“)](#3298) */
export async function inVorlageLautKi(id: string, q: Db | Tx = db): Promise<boolean> {
  const [row] = await q
    .select({ inVorlage: inVorlageSql(schema.documents) })
    .from(schema.documents)
    .where(eq(schema.documents.id, id));
  return row?.inVorlage ?? false;
}

/** Hinweis „angekündigter Abschlag“ und abgeleitete Übernahme in einer Abfrage, für die Detailseite (#3298) */
export async function vorlageHinweiseLautKi(id: string, q: Db | Tx = db): Promise<{ inVorlage: boolean; angekuendigterAbschlag: boolean }> {
  const [row] = await q
    .select({ inVorlage: inVorlageSql(schema.documents), angekuendigterAbschlag: angekuendigterAbschlagSql(schema.documents) })
    .from(schema.documents)
    .where(eq(schema.documents.id, id));
  return { inVorlage: row?.inVorlage ?? false, angekuendigterAbschlag: row?.angekuendigterAbschlag ?? false };
}

/** Der wirksame Zustand eines Belegs; `abgelegt` geht vor `in_vorlage` (#3298) */
export function zustandVon(doc: { status: "neu" | "gebucht" | "wartend"; abgelegtAm?: Date | string | null }, inVorlage: boolean): BelegZustand {
  const abgelegtAm = doc.abgelegtAm ? (doc.abgelegtAm instanceof Date ? doc.abgelegtAm.toISOString() : doc.abgelegtAm) : null;
  return belegZustand({ status: doc.status, abgelegtAm, inVorlage });
}

/** Wirksamer Zustand, Hinweis, Dauerbelege und Abschlagzeilen für die Beleg-Detailseite (#3298) */
export async function detailVorlage(
  id: string,
  doc: { status: "neu" | "gebucht" | "wartend"; abgelegtAm: Date | null },
  extraction: Record<string, unknown> | null,
) {
  const { inVorlage, angekuendigterAbschlag } = await vorlageHinweiseLautKi(id);
  return {
    inVorlage,
    angekuendigterAbschlag,
    zustand: zustandVon(doc, inVorlage),
    vorlagen: await vorlagenZumBeleg(id),
    abschlag: await abschlagZeilen(id, extraction),
  };
}

/** Dauerbelege, deren Datei dieselbe ist wie die dieses Belegs; mehrere möglich (#3298) */
export async function vorlagenZumBeleg(id: string, q: Db | Tx = db): Promise<{ id: string; name: string }[]> {
  const [doc] = await q.select({ sha256: schema.documents.sha256 }).from(schema.documents).where(eq(schema.documents.id, id));
  if (!doc) return [];
  return vorlagenZumSha(doc.sha256, q);
}

/** Dauerbelege zu einer Datei (SHA-256), nach Namen sortiert */
export async function vorlagenZumSha(sha256: string, q: Db | Tx = db): Promise<{ id: string; name: string }[]> {
  return q
    .select({ id: schema.recurringDocuments.id, name: schema.recurringDocuments.name })
    .from(schema.recurringDocuments)
    .where(eq(schema.recurringDocuments.sha256, sha256))
    .orderBy(asc(schema.recurringDocuments.name), asc(schema.recurringDocuments.id));
}

/** Prüft im Transaktionskontext, ob der Beleg abgelegt oder in Vorlage übernommen ist */
export async function vorlagegrundlageInTx(tx: Tx, id: string): Promise<boolean> {
  const [row] = await tx
    .select({ treffer: vorlagegrundlageSql(schema.documents) })
    .from(schema.documents)
    .where(eq(schema.documents.id, id));
  return row?.treffer ?? false;
}

/** Eine Zeile der KI-Auslesung, die „Abschlag laut Schreiben“ als Aufschluesselung zeigt (#3298) */
export interface AbschlagZeile {
  beschreibung: string;
  /** Steuersatz in Basispunkten */
  satz: number;
  /** Netto in Cent */
  netto: Cents;
}

/**
 * Die Zeilen für „Abschlag laut Schreiben“ (#3298, #3386): die **gespeicherten** Positionen des Belegs, dieselbe Quelle
 * wie die Positionsliste. Die rohe KI-Auslesung gilt nur für Altbestand ohne gespeicherte Positionen — eine Korrektur
 * von Hand steht in `document_splits` und nicht in der Auslesung, sonst bliebe die Anzeige samt Klammer auf dem
 * falschen Stand (#3386).
 */
export async function abschlagZeilen(id: string, extraction: Record<string, unknown> | null, q: Db | Tx = db): Promise<AbschlagZeile[]> {
  if (await hatGespeichertePositionen(id, q)) return abschlagZeilenAusSplits(id, q);
  return abschlagZeilenAus(extraction);
}

/**
 * Die Hauptzeilen der gespeicherten Positionen (`parent_id is null`) für „Abschlag laut Schreiben“ (#3386). Eine leere
 * Beschreibung bleibt stehen: `document_splits.description` hat `""` als Vorgabe und die Anzeige braucht nur Netto und
 * Satz. Unterzeilen (Privatanteil, „davon privat“) sind keine Abschlagzeilen und zählen nicht mit.
 */
export async function abschlagZeilenAusSplits(id: string, q: Db | Tx = db): Promise<AbschlagZeile[]> {
  const zeilen = await q
    .select({ beschreibung: schema.documentSplits.description, satz: schema.documentSplits.taxRate, netto: schema.documentSplits.net })
    .from(schema.documentSplits)
    .where(and(eq(schema.documentSplits.documentId, id), isNull(schema.documentSplits.parentId)))
    .orderBy(asc(schema.documentSplits.position));
  return zeilen.map((zeile) => ({ beschreibung: zeile.beschreibung.trim().slice(0, 200), satz: zeile.satz, netto: zeile.netto }));
}

/**
 * Die Belegzeilen aus `documents.extraction.positionen` (rohe KI-Antwort, Beschreibung/Steuersatz/Netto als Text) fuer
 * „Abschlag laut Schreiben“ (#3298), nur noch fuer Altbestand ohne gespeicherte Positionen (#3386); unlesbare oder
 * fehlende Zeilen fallen weg.
 */
export function abschlagZeilenAus(extraction: Record<string, unknown> | null): AbschlagZeile[] {
  const roh = extraction?.positionen;
  if (!Array.isArray(roh)) return [];
  const zeilen: AbschlagZeile[] = [];
  for (const eintrag of roh) {
    if (!eintrag || typeof eintrag !== "object") continue;
    const e = eintrag as Record<string, unknown>;
    const beschreibung = typeof e.beschreibung === "string" ? e.beschreibung.trim().slice(0, 200) : "";
    const satzRoh = typeof e.steuersatz === "string" ? Number(e.steuersatz) : Number.NaN;
    const netto = typeof e.netto === "string" ? decimalToCentsGerundet(e.netto) : null;
    if (!beschreibung || !Number.isFinite(satzRoh) || !netto) continue;
    zeilen.push({ beschreibung, satz: Math.round(satzRoh * 100), netto: netto.cents });
  }
  return zeilen;
}

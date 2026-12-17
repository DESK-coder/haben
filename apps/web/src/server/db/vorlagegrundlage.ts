import { sql, type SQL } from "drizzle-orm";
import type { documents } from "./schema.ts";

/*
 * Vorlagegrundlagen (#3298): Schreiben mit dem Hinweis „angekündigter Abschlag“ oder „Kein Beleg?“ (Vertrag), die an
 * einem Dauerbeleg mit derselben Datei hängen, sind „In Vorlage übernommen“; als kein Buchungsbeleg abgelegte Originale
 * sind „Abgelegt“. Beide bleiben gespeichert `status = 'neu'`. Die Regeln stehen hier als SQL-Text, damit Query-Builder
 * und rohe Abfragen dieselbe Bedingung nutzen; der gemeinsame Fixture-Test prüft sie gegen `belegEinordnung`.
 */

const aliasMuster = /^[a-z_][a-z0-9_]*$/;
const alias = (t: string) => {
  if (!aliasMuster.test(t)) throw new Error(`Ungültiger Tabellen-Alias: ${t}`);
  return t;
};

/** Trennung weg wie `nurZeichen` in beleg-einordnung.ts */
const nurZeichenText = (ausdruck: string) => `regexp_replace(${ausdruck}, '[[:space:]./·-]', '', 'g')`;

/** Nur eine fertige KI-Auslesung ohne erkannte eigene Ausgangsrechnung, wie `keinBelegSql` */
const fertigeKiAuslesung = (t: string) => `${t}.extracted_by = 'ki' and ${t}.extraction_status = 'fertig' and (${t}.extraction -> 'eigeneRechnung') is null`;

/**
 * Die Regel aus `belegEinordnung` als SQL: `angekuendigterAbschlag = !keinBeleg && (kuenftigeForderung || abschlagszahlung)`,
 * `keinBeleg = keinBeleg === true || (kuenftigeForderung && (rechnungsnummer === "" || rechnungsnummer ∈ vertragsnummern))`.
 * Verglichen wird über `nurZeichen` (Leerzeichen, Punkt, Schräge, Mittelpunkt, Bindestrich weg), die Nummer getrimmt und
 * auf 100 Zeichen gekürzt. Gilt nur für eine fertige KI-Auslesung ohne erkannte eigene Ausgangsrechnung, wie `keinBelegSql`.
 */
function einordnungsbedingungen(t: string): { keinBeleg: string; angekuendigterAbschlag: string } {
  const roh = `${t}.extraction`;
  const rn = `left(btrim(coalesce(${roh} ->> 'rechnungsnummer', '')), 100)`;
  const rnSauber = nurZeichenText(rn);
  const kuenftig = `coalesce((${roh} ->> 'kuenftigeForderung')::boolean, false)`;
  const abschlag = `coalesce((${roh} ->> 'abschlagszahlung')::boolean, false)`;
  const flagKeinBeleg = `coalesce((${roh} ->> 'keinBeleg')::boolean, false)`;
  // Ältere Antworten tragen eine einzelne Nummer als Zeichenkette, seit #3011 eine Liste
  const vertragsliste = `(case jsonb_typeof(${roh} -> 'vertragsnummer')
    when 'string' then jsonb_build_array(${roh} -> 'vertragsnummer')
    when 'array' then ${roh} -> 'vertragsnummer'
    else '[]'::jsonb end)`;
  const nurVertragsnummer = `(${rn} <> '' and ${rnSauber} <> '' and exists (
    select 1 from jsonb_array_elements_text(${vertragsliste}) vnr
    where ${nurZeichenText("vnr")} <> '' and ${nurZeichenText("vnr")} = ${rnSauber}))`;
  const ankuendigung = `(${kuenftig} and (${rn} = '' or ${nurVertragsnummer}))`;
  const keinBeleg = `(${flagKeinBeleg} or ${ankuendigung})`;
  return { keinBeleg, angekuendigterAbschlag: `(not ${keinBeleg} and (${kuenftig} or ${abschlag}))` };
}

/** Hinweis „angekündigter Abschlag“ als SQL, dieselbe Entscheidung wie `belegEinordnung` */
export function angekuendigterAbschlagText(tabelle = "documents"): string {
  const t = alias(tabelle);
  return `coalesce((${fertigeKiAuslesung(t)} and ${einordnungsbedingungen(t).angekuendigterAbschlag}), false)`;
}

/** „Kein Beleg?“ (auch Vertrag) als SQL, dieselbe Entscheidung wie `belegEinordnung` */
export function keinBelegText(tabelle = "documents"): string {
  const t = alias(tabelle);
  return `coalesce((${fertigeKiAuslesung(t)} and ${einordnungsbedingungen(t).keinBeleg}), false)`;
}

/** „In Vorlage übernommen“: ungebuchtes Original mit Abschlags- oder Kein-Beleg-Hinweis und Dauerbeleg mit derselben Datei */
export function inVorlageText(tabelle = "documents"): string {
  const t = alias(tabelle);
  return `(${t}.status = 'neu' and ${t}.recurring_document_id is null
    and (${angekuendigterAbschlagText(t)} or ${keinBelegText(t)})
    and exists (select 1 from recurring_documents vorlage where vorlage.sha256 = ${t}.sha256))`;
}

/** Vorlagegrundlage: abgelegt oder in Vorlage übernommen (#3298) */
export function vorlagegrundlageText(tabelle = "documents"): string {
  const t = alias(tabelle);
  return `(${t}.abgelegt_am is not null or ${inVorlageText(t)})`;
}

/** Für den Query-Builder: dieselbe Regel mit dem Tabellennamen `documents` */
export const angekuendigterAbschlagSql = (_d: typeof documents): SQL<boolean> => sql<boolean>`${sql.raw(angekuendigterAbschlagText("documents"))}`;
export const keinBelegSql = (_d: typeof documents): SQL<boolean> => sql<boolean>`${sql.raw(keinBelegText("documents"))}`;
export const inVorlageSql = (_d: typeof documents): SQL<boolean> => sql<boolean>`${sql.raw(inVorlageText("documents"))}`;
export const vorlagegrundlageSql = (_d: typeof documents): SQL<boolean> => sql<boolean>`${sql.raw(vorlagegrundlageText("documents"))}`;

/** Bedingung als roher Ausdruck mit Tabellen-Alias, für `db.execute` und Unterabfragen */
export const inVorlageRaw = (tabelle: string): SQL => sql.raw(inVorlageText(tabelle));

import { abweichendeZeitraeume, type KleinunternehmerStand, kleinunternehmerVerlauf, letztesEinschalten } from "@haben/core";
import { sql } from "drizzle-orm";
import { formatDate } from "../../../lib/format.ts";
import type { Tx } from "../../db/index.ts";
import { type Company, kleinunternehmerStand } from "../stammdaten/index.ts";

/*
 * Der Wechseltag (#2772) deutet den bisherigen Stand rückwirkend um. Was ihn sperrt, prüfen App und Trigger
 * gemeinsam in haben_regelbesteuerung_festgehalten, einschließlich der Ausnahme für vollständige Stornopaare
 * ab dem früheren Wechseltag (#2842). Die App ermittelt aus dem Verlauf auch die betroffenen Zeiträume davor
 * und nennt, wenn möglich, den frühesten freien Tag.
 */

type Bisher = Pick<Company, "kleinunternehmer" | "regelbesteuerungAb">;

function tagDanach(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

function festgehalten(tx: Tx, von: string | null, bis: string | null = null) {
  return tx.execute<{ datum: string; art: string }>(sql`select datum::text, art from haben_regelbesteuerung_festgehalten(${von}, ${bis})`);
}

// Der Tag nach der letzten offenen Buchung kann ein Stornopaar trennen (#2842).
// Jedes dann allein stehende Storno verschiebt den Vorschlag mindestens einen Tag weiter.
async function ersterFreierTag(tx: Tx, gesperrtBis: string, spaetestens: string): Promise<string | null> {
  const tag = tagDanach(gesperrtBis);
  if (tag > spaetestens) return null;
  const [eintrag] = await festgehalten(tx, tag);
  return eintrag ? ersterFreierTag(tx, eintrag.datum, spaetestens) : tag;
}

/** Warum der Tag nicht geht, mit dem frühesten möglichen, wo es einen gibt; null = frei */
export async function regelbesteuerungAbProblem(tx: Tx, bisher: Bisher, ab: string | null, today: string): Promise<string | null> {
  if (ab === null || (!bisher.kleinunternehmer && ab === bisher.regelbesteuerungAb)) return null;
  if (ab > today) return `Regelbesteuerung ab: Der ${formatDate(ab)} liegt in der Zukunft.`;
  // Unter der Sperre der Hash-Kette, die auch jede Buchung nimmt: Sonst sähe die Prüfung eine gleichzeitige Buchung nicht,
  // und erst die Datenbank lehnte ab, ohne den frühesten möglichen Tag zu nennen
  await tx.execute(sql`select haben_lock_audit_chain()`);
  const alt = await kleinunternehmerStand(tx);
  const eingeschaltet = letztesEinschalten(alt);
  // Ohne eingetragenen Tag zählt die damalige Umstellung. Ab dem früheren der beiden Tage
  // müssen Original und Storno vollständig im geprüften Zeitraum liegen.
  const alterTag = bisher.kleinunternehmer ? null : (bisher.regelbesteuerungAb ?? kleinunternehmerVerlauf(alt).at(-1)?.von ?? null);
  const hinweis = async (gesperrtBis: string, beimAusschalten: string) => {
    const fruehestens = await ersterFreierTag(tx, gesperrtBis, alterTag ?? today);
    if (fruehestens) return `Frühestens möglich ist der ${formatDate(fruehestens)}.`;
    return bisher.kleinunternehmer ? beimAusschalten : "Der Tag lässt sich nicht mehr ändern.";
  };
  if (eingeschaltet !== null && ab <= eingeschaltet) {
    const dann = await hinweis(eingeschaltet, "Ohne Angabe gilt die Regelbesteuerung ab heute.");
    return `Regelbesteuerung ab: Der ${formatDate(ab)} liegt nicht nach dem letzten Wechsel zum Kleinunternehmer am ${formatDate(eingeschaltet)}. ${dann}`;
  }
  const von = alterTag !== null && alterTag < ab ? alterTag : ab;
  const [danach] = await festgehalten(tx, von);
  if (danach) {
    const wann = `Am ${formatDate(danach.datum)} ist unter dem bisherigen Stand schon ${danach.art} festgehalten.`;
    if (von !== ab) return `Regelbesteuerung ab: ${wann} Der ${formatDate(alterTag!)} lässt sich deshalb nicht mehr nach hinten verschieben.`;
    const dann = await hinweis(danach.datum, "Ein früherer Tag als heute geht nicht mehr; ohne Angabe gilt die Regelbesteuerung ab heute.");
    return `Regelbesteuerung ab: ${wann} ${dann}`;
  }
  const neu: KleinunternehmerStand = { aenderungen: [...alt.aenderungen, { date: ab, value: false, ab: true }], aktuell: false };
  for (const zeitraum of abweichendeZeitraeume(alt, neu)) {
    if (zeitraum.von !== null && zeitraum.von >= von) continue;
    // Ab `von` ist nichts festgehalten (oben), der Zeitraum braucht also kein Ende davor
    const [davor] = await festgehalten(tx, zeitraum.von, zeitraum.bis);
    if (davor) {
      return `Regelbesteuerung ab: Vor dem ${formatDate(ab)} galt bisher die Regelbesteuerung, und am ${formatDate(davor.datum)} ist darunter schon ${davor.art} festgehalten. Als Kleinunternehmer lässt sich diese Zeit nicht mehr eintragen.`;
    }
  }
  return null;
}

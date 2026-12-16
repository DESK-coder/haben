/**
 * Gleichnamige Zeilen aus Kontakte.csv (#3024): Papierkram führt Kunde und Lieferant derselben Firma als zwei Zeilen
 * mit eigener Nummer (Muster aus einem echten Export, keine Formatbeschreibung nennt es). Der Name allein sagt deshalb
 * nicht, ob zwei Zeilen derselbe Kontakt sind: Ein Name wird ein Kontakt, wenn sich keine zwei seiner Zeilen in
 * Kundennummer, Lieferantennummer, USt-IdNr. oder IBAN widersprechen; sonst bleibt jede Zeile ein eigener Kontakt.
 */
import type { PapierkramExportContact } from "./types.ts";

const IDENTITY = ["kundennummer", "lieferantennummer", "ustId", "iban"] as const;
const NAMES_IN_WARNING = 5;

/** Name, wie ihn auch die Suche nach vorhandenen Kontakten vergleicht */
export function papierkramContactNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/** Kein Merkmal hat unter den Zeilen zwei verschiedene Werte; leer widerspricht nichts */
function sameContact(rows: PapierkramExportContact[]): boolean {
  return IDENTITY.every((field) => new Set(rows.map((row) => row[field]).filter(Boolean)).size <= 1);
}

const isCustomer = (row: PapierkramExportContact) => row.art !== "lieferant";
const isSupplier = (row: PapierkramExportContact) => row.art === "lieferant" || row.art === "beide";

function artOf(rows: PapierkramExportContact[]): PapierkramExportContact["art"] {
  const supplier = rows.some(isSupplier);
  if (supplier) return rows.some(isCustomer) ? "beide" : "lieferant";
  return rows.every((row) => row.art === "unbekannt") ? "unbekannt" : "kunde";
}

/**
 * Die erste Zeile gilt, spätere ergänzen Rolle, Nummer und leere Felder. Die Anschrift kommt samt Land als Ganzes aus
 * der ersten Zeile, die eine hat: Straße der einen und Ort der anderen ergäben eine Anschrift, die es nicht gibt.
 */
function merged(rows: PapierkramExportContact[]): PapierkramExportContact {
  const first = rows[0]!;
  const address = rows.find((row) => row.strasse || row.plz || row.ort) ?? first;
  const filled = (field: "kundennummer" | "lieferantennummer" | "email" | "telefon" | "ustId" | "iban" | "notiz") =>
    rows.find((row) => row[field])?.[field] ?? "";
  return {
    ...first,
    art: artOf(rows),
    kundennummer: filled("kundennummer"),
    lieferantennummer: filled("lieferantennummer"),
    strasse: address.strasse,
    plz: address.plz,
    ort: address.ort,
    land: address.land,
    email: filled("email"),
    telefon: filled("telefon"),
    ustId: filled("ustId"),
    iban: filled("iban"),
    notiz: filled("notiz"),
  };
}

function namesOf(groups: PapierkramExportContact[][]): string {
  const names = groups.map((rows) => rows[0]!.name.trim());
  const more = names.length - NAMES_IN_WARNING;
  return more > 0 ? `${names.slice(0, NAMES_IN_WARNING).join(", ")} und ${more} weitere` : names.join(", ");
}

function warningOf(groups: PapierkramExportContact[][]): string[] {
  const repeated = groups.filter((rows) => rows.length > 1);
  if (repeated.length === 0) return [];
  const joined = repeated.filter(sameContact);
  const apart = repeated.filter((rows) => !sameContact(rows));
  const parts = [
    joined.length > 0 && `Zu einem Kontakt zusammengelegt: ${namesOf(joined)}.`,
    apart.length > 0 && `Getrennt angelegt, weil Nummer, USt-IdNr. oder IBAN verschieden sind: ${namesOf(apart)}.`,
  ].filter(Boolean);
  return [`Kontakte.csv: ${repeated.length} Namen stehen mehrfach darin. ${parts.join(" ")}`];
}

/** Kontakte in der Reihenfolge der Datei; ein zusammengelegter steht an der Stelle seiner ersten Zeile */
export function mergePapierkramContacts(rows: PapierkramExportContact[]): { contacts: PapierkramExportContact[]; warnings: string[] } {
  const byName = new Map<string, PapierkramExportContact[]>();
  for (const row of rows) {
    const key = papierkramContactNameKey(row.name);
    byName.set(key, [...(byName.get(key) ?? []), row]);
  }
  const contacts = rows.flatMap((row) => {
    const group = byName.get(papierkramContactNameKey(row.name))!;
    if (group.length === 1 || !sameContact(group)) return [row];
    return group[0] === row ? [merged(group)] : [];
  });
  return { contacts, warnings: warningOf([...byName.values()]) };
}

import type { Cents } from "@haben/core";
import { isBlankRow, parseCsv } from "../csv.ts";
import { decodeText } from "../decode.ts";
import { normalizeText, parseDate, parseGermanAmount } from "../text.ts";
import { PapierkramExportError } from "./errors.ts";
import type { PapierkramExportContact, PapierkramExportPaymentRow } from "./types.ts";

const LAND: Record<string, string> = {
  deutschland: "DE",
  germany: "DE",
  de: "DE",
  österreich: "AT",
  austria: "AT",
  at: "AT",
  schweiz: "CH",
  switzerland: "CH",
  ch: "CH",
  niederlande: "NL",
  netherlands: "NL",
  nl: "NL",
};

export function landCode(value: string): string {
  const key = normalizeText(value).toLowerCase();
  if (!key) return "DE";
  if (/^[a-z]{2}$/i.test(key)) return key.toUpperCase();
  return LAND[key] ?? "DE";
}

export function rowsOf(bytes: Uint8Array, label: string): { header: string[]; rows: string[][] } {
  const text = decodeText(bytes);
  const parsed = parseCsv(text, ";");
  if (parsed.length === 0) throw new PapierkramExportError(`${label}: Datei ist leer.`);
  const header = parsed[0]!.map((h) => h.replace(/^\uFEFF/, "").trim());
  const rows = parsed.slice(1).filter((row) => !isBlankRow(row));
  return { header, rows };
}

export function indexOf(header: string[], names: string[]): number {
  const normalized = header.map((h) => h.trim().toLowerCase());
  for (const name of names) {
    const idx = normalized.indexOf(name.toLowerCase());
    if (idx >= 0) return idx;
  }
  return -1;
}

export function requireColumn(header: string[], names: string[], label: string): number {
  const idx = indexOf(header, names);
  if (idx < 0) throw new PapierkramExportError(`${label}: Spalte „${names[0]}“ fehlt.`);
  return idx;
}

export function cell(row: string[], idx: number): string {
  return normalizeText(row[idx] ?? "");
}

export function amountOf(value: string, where: string): Cents {
  const amount = parseGermanAmount(value || "0");
  if (amount === null) throw new PapierkramExportError(`${where}: ungültiger Betrag „${value}“.`);
  return amount;
}

export function dateOf(value: string, where: string, required: boolean): string | null {
  if (!normalizeText(value)) {
    if (required) throw new PapierkramExportError(`${where}: Datum fehlt.`);
    return null;
  }
  const date = parseDate(value);
  if (!date) throw new PapierkramExportError(`${where}: ungültiges Datum „${value}“.`);
  return date;
}

export function recordOf(header: string[], row: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  header.forEach((name, i) => {
    out[name] = row[i] ?? "";
  });
  return out;
}

function contactArt(value: string): PapierkramExportContact["art"] {
  const key = value.toLowerCase();
  if (key.includes("kunde") && key.includes("lieferant")) return "beide";
  if (key.includes("kunde")) return "kunde";
  if (key.includes("lieferant")) return "lieferant";
  return "unbekannt";
}

/** Eine Zeile hat eine Nummer; ohne erkennbare Kontaktart gilt sie wie bisher als Kundennummer */
function contactNumbers(art: PapierkramExportContact["art"], nummer: string) {
  return { art, kundennummer: art === "lieferant" ? "" : nummer, lieferantennummer: art === "lieferant" || art === "beide" ? nummer : "" };
}

/** Liest Kontakte.csv */
export function readKontakteCsv(bytes: Uint8Array): PapierkramExportContact[] {
  const { header, rows } = rowsOf(bytes, "Kontakte.csv");
  const name = requireColumn(header, ["Name"], "Kontakte.csv");
  const art = requireColumn(header, ["Kontaktart"], "Kontakte.csv");
  const nummer = requireColumn(header, ["Kunden-/Lieferantennr.", "Kunden-/Lieferantennr"], "Kontakte.csv");
  const strasse = indexOf(header, ["Straße (Post)", "Straße (Haus)"]);
  const plz = indexOf(header, ["PLZ (Post)", "PLZ (Haus)"]);
  const ort = indexOf(header, ["Stadt (Post)", "Stadt (Haus)"]);
  const land = indexOf(header, ["Land (Post)", "Land"]);
  const email = indexOf(header, ["E-Mail"]);
  const telefon = indexOf(header, ["Telefon"]);
  const ustId = indexOf(header, ["UStID", "USt-IdNr."]);
  const iban = indexOf(header, ["IBAN"]);
  const notiz = indexOf(header, ["Notiz"]);
  return rows.map((row) => ({
    name: cell(row, name),
    ...contactNumbers(contactArt(cell(row, art)), cell(row, nummer)),
    strasse: strasse >= 0 ? cell(row, strasse) : "",
    plz: plz >= 0 ? cell(row, plz) : "",
    ort: ort >= 0 ? cell(row, ort) : "",
    land: landCode(land >= 0 ? cell(row, land) : ""),
    email: email >= 0 ? cell(row, email) : "",
    telefon: telefon >= 0 ? cell(row, telefon) : "",
    ustId: ustId >= 0 ? cell(row, ustId).replace(/\s+/g, "").toUpperCase() : "",
    iban: iban >= 0 ? cell(row, iban).replace(/\s+/g, "").toUpperCase() : "",
    notiz: notiz >= 0 ? cell(row, notiz) : "",
    raw: recordOf(header, row),
  }));
}

export interface InvoiceCsvRow {
  number: string;
  subject: string;
  customer: string;
  customerNumber: string;
  date: string;
  dueDate: string | null;
  status: string;
  typ: string;
  net: Cents;
  tax: Cents;
  gross: Cents;
  paid: Cents;
  paidDate: string | null;
  note: string;
  draft: boolean;
  raw: Record<string, string>;
}

/** Liest Rechnungen.csv; Entwürfe bleiben mit draft=true in der Liste für die Zählung */
export function readRechnungenCsv(bytes: Uint8Array): InvoiceCsvRow[] {
  const { header, rows } = rowsOf(bytes, "Rechnungen.csv");
  const number = requireColumn(header, ["Rechnungsnr.", "Rechnungsnr"], "Rechnungen.csv");
  const subject = indexOf(header, ["Betreff"]);
  const customer = requireColumn(header, ["Kunde"], "Rechnungen.csv");
  const customerNumber = indexOf(header, ["Kundennummer"]);
  const date = requireColumn(header, ["Datum"], "Rechnungen.csv");
  const due = indexOf(header, ["Fälligkeitsdatum"]);
  const status = requireColumn(header, ["Status"], "Rechnungen.csv");
  const typ = indexOf(header, ["Typ"]);
  const net = requireColumn(header, ["Netto"], "Rechnungen.csv");
  const tax = requireColumn(header, ["USt.", "USt"], "Rechnungen.csv");
  const gross = requireColumn(header, ["Brutto"], "Rechnungen.csv");
  const paid = indexOf(header, ["Bezahlt"]);
  const paidDate = indexOf(header, ["letztes Bezahldatum"]);
  const note = indexOf(header, ["Notiz"]);
  return rows.map((row, i) => {
    const where = `Rechnungen.csv Zeile ${i + 2}`;
    const num = cell(row, number);
    const statusText = cell(row, status);
    const draft = /^entwurf$/i.test(num) || /^entwurf$/i.test(statusText);
    return {
      number: num,
      subject: subject >= 0 ? cell(row, subject) : "",
      customer: cell(row, customer),
      customerNumber: customerNumber >= 0 ? cell(row, customerNumber) : "",
      date: dateOf(cell(row, date), where, true)!,
      dueDate: due >= 0 ? dateOf(cell(row, due), where, false) : null,
      status: statusText,
      typ: typ >= 0 ? cell(row, typ) : "Rechnung",
      net: amountOf(cell(row, net), where),
      tax: amountOf(cell(row, tax), where),
      gross: amountOf(cell(row, gross), where),
      paid: paid >= 0 ? amountOf(cell(row, paid), where) : 0,
      paidDate: paidDate >= 0 ? dateOf(cell(row, paidDate), where, false) : null,
      note: note >= 0 ? cell(row, note) : "",
      draft,
      raw: recordOf(header, row),
    };
  });
}

export interface ExpenseCsvRow {
  number: string;
  subject: string;
  supplier: string;
  date: string;
  dueDate: string | null;
  paidDate: string | null;
  status: string;
  net: Cents;
  tax: Cents;
  gross: Cents;
  privateShare: string;
  provenance: string;
  categories: string;
  note: string;
  raw: Record<string, string>;
}

/** Liest Belege.csv; Beträge bleiben mit Vorzeichen aus der Datei */
export function readBelegeCsv(bytes: Uint8Array): ExpenseCsvRow[] {
  const { header, rows } = rowsOf(bytes, "Belege.csv");
  const number = requireColumn(header, ["Belegnummer"], "Belege.csv");
  const subject = indexOf(header, ["Gegenstand"]);
  const supplier = requireColumn(header, ["Lieferant"], "Belege.csv");
  const date = requireColumn(header, ["Datum"], "Belege.csv");
  const due = indexOf(header, ["Zahlungsfrist"]);
  const paidDate = indexOf(header, ["Zahlung am"]);
  const status = requireColumn(header, ["Status"], "Belege.csv");
  const net = requireColumn(header, ["Netto"], "Belege.csv");
  const tax = requireColumn(header, ["USt.", "USt"], "Belege.csv");
  const gross = requireColumn(header, ["Brutto"], "Belege.csv");
  const privateShare = indexOf(header, ["Privatanteil"]);
  const provenance = indexOf(header, ["Herkunftsort"]);
  const categories = indexOf(header, ["Kategorien"]);
  const note = indexOf(header, ["Notizen", "Notiz"]);
  return rows.map((row, i) => {
    const where = `Belege.csv Zeile ${i + 2}`;
    return {
      number: cell(row, number),
      subject: subject >= 0 ? cell(row, subject) : "",
      supplier: cell(row, supplier),
      date: dateOf(cell(row, date), where, true)!,
      dueDate: due >= 0 ? dateOf(cell(row, due), where, false) : null,
      paidDate: paidDate >= 0 ? dateOf(cell(row, paidDate), where, false) : null,
      status: cell(row, status),
      net: amountOf(cell(row, net), where),
      tax: amountOf(cell(row, tax), where),
      gross: amountOf(cell(row, gross), where),
      privateShare: privateShare >= 0 ? cell(row, privateShare) : "",
      provenance: provenance >= 0 ? cell(row, provenance) : "",
      categories: categories >= 0 ? cell(row, categories) : "",
      note: note >= 0 ? cell(row, note) : "",
      raw: recordOf(header, row),
    };
  });
}

/** Liest Zahlungseingänge.csv (Dateiname mit oder ohne Umlaut) */
export function readZahlungseingaengeCsv(bytes: Uint8Array): PapierkramExportPaymentRow[] {
  const { header, rows } = rowsOf(bytes, "Zahlungseingänge.csv");
  const booking = requireColumn(header, ["Buchung"], "Zahlungseingänge.csv");
  const customerNumber = indexOf(header, ["Kundennummer"]);
  const invoiceNumber = indexOf(header, ["Rechnungsnummer"]);
  const expenseNumber = indexOf(header, ["Belegnummer"]);
  const date = requireColumn(header, ["Datum"], "Zahlungseingänge.csv");
  const amount = requireColumn(header, ["Betrag"], "Zahlungseingänge.csv");
  return rows.map((row, i) => {
    const where = `Zahlungseingänge.csv Zeile ${i + 2}`;
    return {
      booking: cell(row, booking),
      customerNumber: customerNumber >= 0 ? cell(row, customerNumber) : "",
      invoiceNumber: invoiceNumber >= 0 ? cell(row, invoiceNumber) : "",
      expenseNumber: expenseNumber >= 0 ? cell(row, expenseNumber) : "",
      date: dateOf(cell(row, date), where, true)!,
      amount: amountOf(cell(row, amount), where),
      raw: recordOf(header, row),
    };
  });
}

export {
  readAngeboteCsv,
  readBankverbindungenCsv,
  readKontoumsaetzeCsv,
  readLieferscheineCsv,
  readMahnungenCsv,
  readWarenCsv,
  readZeiteintraegeCsv,
  type AngebotCsvRow,
  type LieferscheinCsvRow,
  type MahnungCsvRow,
  type WarenCsvRow,
} from "./csv-extra.ts";

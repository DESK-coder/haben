import type { Allocation, Recurrence } from "@haben/core";

/** Werte des Dauerbeleg-Formulars, wie es sie speichert und an den Server schickt (#1975, #3298) */
export interface DauerbelegValues {
  name: string;
  supplierName: string;
  supplierUstId: string;
  supplierContactId: string | null;
  reference: string;
  payment: "bank" | "privat" | "kasse";
  /** Positionen der Vorlage (#1975): Kategorie, Beschreibung, Schlüssel und an einer Entnahme der Verweis auf ihre Zeile */
  amounts: {
    taxRate: 1900 | 700 | 0;
    net: number;
    tax: number;
    category: string;
    description?: string;
    kost1Id?: string | null;
    kost2Id?: string | null;
    key?: string;
    parentKey?: string | null;
    /** Nur an einer Entnahme: die Fläche, aus der ihr Betrag entsteht (#2812) */
    allocation?: Allocation | null;
  }[];
  taxShown: boolean;
  /** Kleinbetragsrechnung: Endbetrag mit Steuersatz bis 250 € je Termin (§ 33 UStDV, #1101) */
  kleinbetrag: boolean;
  note: string;
  recurrence: Recurrence;
  nextDate: string;
  /** Vertragsbeginn (gilt ab), optional; steuert den Lauf nicht (#3274) */
  startDate: string | null;
  endDate: string | null;
  dueDays: number;
}

/** Erster Tag des nächsten Monats als Vorschlag für den ersten Beleg */
export function naechsterMonatserster(today: string): string {
  const [jahr, monat] = today.split("-").map(Number);
  if (!jahr || !monat) return "";
  return new Date(Date.UTC(jahr, monat, 1)).toISOString().slice(0, 10);
}

/** Leeres Formular für einen neuen Dauerbeleg (#3298) */
export function leererDauerbeleg(today: string): DauerbelegValues {
  return {
    name: "",
    supplierName: "",
    supplierUstId: "",
    supplierContactId: null,
    reference: "",
    payment: "bank",
    amounts: [{ taxRate: 0, net: 0, tax: 0, category: "" }],
    taxShown: false,
    kleinbetrag: false,
    note: "",
    recurrence: "P1M",
    nextDate: naechsterMonatserster(today),
    // Vorbelegt mit dem ersten Termin, änderbar; leer erlaubt (#3274)
    startDate: naechsterMonatserster(today),
    endDate: null,
    dueDays: 0,
  };
}

import { type DocumentListStatus, formatEuro, germanDay, inCentRange, kategorieMitKonto, parseEuroSearchRange, type Kontenrahmen } from "@haben/core";
import { z } from "zod";
import { formatDayMonth } from "./format.ts";
import { imZeitraum, type ListenZeitraum, zeitraumFelder } from "./listen-zeitraum.ts";

/*
 * Filter, Suche und Sortierung der Belegliste. Der Server wendet sie an und schickt höchstens die Grenze an Zeilen (#2118);
 * die Seite sucht mit denselben Funktionen im Browser, solange alle Treffer geladen sind.
 */

/**
 * Filter der Belegliste in der Adresse. Ohne Angabe wählt die Seite „Zu prüfen“, solange Belege warten, sonst „Alle“
 * (#2872); „Alle“ steht deshalb ausdrücklich als `alle` in der Adresse. „Gebucht“ zählt auch stornierte Belege, die im Code „gebucht“
 * bleiben. „Kein Beleg“ sind die ungebuchten, die laut KI gar kein Beleg sind (#2353); sie zählen auch zu „Zu prüfen“.
 */
export type BelegFilter = "alle" | "pruefen" | "kein-beleg" | "gebucht";
export const BELEG_FILTER = ["alle", "pruefen", "kein-beleg", "gebucht"] as const satisfies readonly BelegFilter[];

/** Spaltenköpfe, nach denen die Liste sortiert (#1112) */
export const BELEG_SPALTEN = ["datum", "lieferant", "kategorie", "brutto", "status"] as const;
export type BelegSpalte = (typeof BELEG_SPALTEN)[number];
export const RICHTUNGEN = ["auf", "ab"] as const;

/** So lang darf die Suche sein, wie das Suchfeld sie annimmt */
export const BELEG_SUCHE_HOECHSTENS = 200;

/** Was die Adresse der Belegliste wählt, für die Server-Funktion; eine längere Suche (etwa von Hand in der Adresse) wird gekürzt, statt die Seite scheitern zu lassen */
export const beleglisteSchema = z.object({
  status: z.enum(BELEG_FILTER).optional(),
  suche: z
    .string()
    .transform((suche) => suche.slice(0, BELEG_SUCHE_HOECHSTENS))
    .optional(),
  sort: z.enum(BELEG_SPALTEN).optional(),
  dir: z.enum(RICHTUNGEN).optional(),
  /** Zeitraum nach Belegdatum (#2330), beide Tage eingeschlossen */
  ...zeitraumFelder,
});
export type BelegAuswahl = z.output<typeof beleglisteSchema>;

export type ExtractionStatus = "keine" | "wartet" | "laeuft" | "fertig" | "fehler";
/**
 * Zahlungsstand eines gebuchten, nicht stornierten Belegs über das Geschäftskonto in der Belegliste (#2187), wie die
 * Rechnungsliste: `bezahlt` aus Sicht des Belegs (die Abbuchung −119,00 bezahlt 119,00), `am` letzte Zahlung, Ausbuchung
 * oder Verrechnung. Bar und privat Bezahltes hat keinen Stand, es ist mit dem Buchen bezahlt.
 */
export interface BelegZahlung {
  stand: DocumentListStatus;
  bezahlt: number;
  brutto: number;
  am: string | null;
  faellig: string | null;
}

const ZAHLUNG_TEXT = { bezahlt: "Bezahlt", teilbezahlt: "Teilbezahlt", offen: "Offen" } as const satisfies Record<DocumentListStatus, string>;

/** Auskunft unter dem Zahlungsstand, wie bei der Rechnung (invoiceStatusDetail) */
export function belegZahlungAuskunft(z: BelegZahlung): string | null {
  if (z.stand === "bezahlt") return z.am ? `am ${formatDayMonth(z.am)}` : null;
  if (z.stand === "teilbezahlt") return `${formatEuro(z.bezahlt)} von ${formatEuro(z.brutto)}`;
  return z.faellig ? `fällig ${formatDayMonth(z.faellig)}` : null;
}

/** Monat eines Kurses (JJJJ-MM) als MM/JJ, etwa 03/26 */
export const kursMonatKurz = (monat: string) => `${monat.slice(5, 7)}/${monat.slice(2, 4)}`;

/** Hinweis am Status „Wartend“: worauf der Beleg wartet */
export function wartendHinweis(kursMonat: string | null): string {
  return `Wird gebucht, sobald der Fremdwährungsumrechnungskurs${kursMonat ? ` für ${kursMonatKurz(kursMonat)}` : ""} bekannt ist.`;
}

type Zustand = {
  status: "neu" | "gebucht" | "wartend";
  extractionStatus: ExtractionStatus;
  cancelled?: boolean;
  zahlung?: Pick<BelegZahlung, "stand"> | null;
  /** Laut KI gar kein Beleg (#2353) */
  keinBeleg?: boolean;
};

/** Das Wort des Status; die Belegliste sortiert nach demselben Text, den die Zelle zeigt */
export function documentStatusText({ status, extractionStatus, cancelled = false, zahlung = null, keinBeleg = false }: Zustand): string {
  if (status === "gebucht") return cancelled ? "Storniert" : zahlung ? ZAHLUNG_TEXT[zahlung.stand] : "Gebucht";
  if (status === "wartend") return "Wartend";
  if (extractionStatus === "laeuft") return "Wird ausgelesen";
  if (extractionStatus === "wartet") return "Wartet auf Auslesung";
  if (extractionStatus === "fehler") return "Prüfen";
  return keinBeleg ? "Kein Beleg?" : "Zu prüfen";
}

/**
 * „Zu prüfen“ sind alle Belege mit Status „neu“, wie die Zahl im Seitenkopf; „Kein Beleg“ ein Teil davon (#2353).
 * „Gebucht“ zeigt auch die wartenden: Sie sind gebucht, nur der Kurs fehlt noch
 */
export function filterBelege<T extends { status: "neu" | "gebucht" | "wartend"; keinBeleg?: boolean }>(documents: T[], filter: BelegFilter | undefined): T[] {
  if (!filter || filter === "alle") return documents;
  if (filter === "kein-beleg") return documents.filter((doc) => doc.status === "neu" && doc.keinBeleg === true);
  return documents.filter((doc) => (filter === "pruefen" ? doc.status === "neu" : doc.status !== "neu"));
}

/** Der Filter, mit dem die Liste ohne Angabe in der Adresse öffnet (#2872): „Zu prüfen“, solange Belege warten, sonst „Alle“ */
export const standardFilter = (offen: number): "pruefen" | "alle" => (offen > 0 ? "pruefen" : "alle");

/** Belege im Zeitraum (#2330) nach Belegdatum; ohne Belegdatum (noch nicht ausgelesen) zählt der Tag des Hochladens */
export function belegeImZeitraum<T extends { documentDate: string | null; uploadedAt: Date | string }>(documents: T[], zeitraum: ListenZeitraum): T[] {
  if (!zeitraum.von && !zeitraum.bis) return documents;
  return documents.filter((doc) => imZeitraum(doc.documentDate ?? germanDay(new Date(doc.uploadedAt)), zeitraum));
}

/**
 * Suchfeld über der Liste: Lieferant, Belegnummer, Dateiname oder Betrag (auch als Spanne); dazu die Belege aus
 * `nachText`, die der Server über Positionsbeschreibung oder Notiz gefunden hat (#2075)
 */
export function sucheBelege<T extends { id: string; supplierName: string; invoiceNumber: string | null; filename: string; gross: number }>(
  documents: T[],
  query: string,
  nachText: ReadonlySet<string> = new Set(),
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return documents;
  const range = parseEuroSearchRange(query);
  return documents.filter(
    (doc) =>
      nachText.has(doc.id) ||
      [doc.supplierName, doc.invoiceNumber, doc.filename].some((v) => v?.toLowerCase().includes(needle)) ||
      (range !== null && inCentRange(range, doc.gross)),
  );
}

/* Texte der Spalten Lieferant und Kategorie; die Sortierung nimmt dieselben, damit die Liste so sortiert ist, wie sie aussieht */
export const lieferantText = (doc: { supplierName: string; filename: string }) => doc.supplierName || doc.filename;
export const kategorieText = (doc: { category: string | null; splitCount: number }, kontenrahmen: Kontenrahmen) =>
  doc.category ? kategorieMitKonto(kontenrahmen, doc.category) : doc.splitCount > 0 ? `Aufgeteilt auf ${doc.splitCount} Zeilen` : "–";

const statusText = (doc: Zustand & { cancelledOn: string | null }) => documentStatusText({ ...doc, cancelled: doc.cancelledOn !== null });

type Sortierbar = Parameters<typeof lieferantText>[0] &
  Parameters<typeof kategorieText>[0] &
  Parameters<typeof statusText>[0] & { gross: number; documentDate: string | null };

/** Nach der gewählten Spalte; ohne Wahl bleibt die Reihenfolge der Eingabe: zuletzt hochgeladen zuerst (#1735) */
export function sortiere<T extends Sortierbar>(rows: T[], sort: BelegSpalte | undefined, dir: "auf" | "ab", kontenrahmen: Kontenrahmen): T[] {
  if (!sort) return rows;
  const richtung = dir === "auf" ? 1 : -1;
  return [...rows].sort((a, b) => {
    switch (sort) {
      case "lieferant":
        return richtung * lieferantText(a).localeCompare(lieferantText(b), "de");
      case "kategorie":
        return richtung * kategorieText(a, kontenrahmen).localeCompare(kategorieText(b, kontenrahmen), "de");
      case "brutto":
        return richtung * (a.gross - b.gross);
      case "status":
        return richtung * statusText(a).localeCompare(statusText(b), "de");
      default:
        return richtung * (a.documentDate ?? "").localeCompare(b.documentDate ?? "");
    }
  });
}

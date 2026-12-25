/** Belegarten, unter denen eine Ausgangsrechnung anders heißt als „Rechnung“; Spalte document_type an invoices (#3744) */
export const INVOICE_DOCUMENT_TYPES = ["gutschrift"] as const;

/** „gutschrift“: vom Kunden im Gutschriftverfahren ausgestellt (§ 14 Abs. 2 Satz 5 UStG); steuerlich eine Rechnung */
export type InvoiceDocumentType = (typeof INVOICE_DOCUMENT_TYPES)[number];

/** Belegart, wie Formular und Datenbank sie nennen; leer heißt Rechnung */
export type Belegart = "rechnung" | InvoiceDocumentType | null | undefined;

const WORTE = {
  rechnung: { wort: "Rechnung", mehrzahl: "Rechnungen", nummer: "Rechnungsnummer", datum: "Rechnungsdatum", betrag: "Rechnungsbetrag" },
  gutschrift: { wort: "Gutschrift", mehrzahl: "Gutschriften", nummer: "Nummer der Gutschrift", datum: "Gutschriftdatum", betrag: "Gutschriftbetrag" },
} as const;

/**
 * Wie der Beleg in Oberfläche, Meldungen, E-Mail und Mahnung heißt, damit jede Stelle dieselben Wörter nimmt. Beide sind
 * weiblich: „zur ${wort}“ und „die ${wort}“ passen für beide.
 */
export const belegartWorte = (art: Belegart) => WORTE[art ?? "rechnung"];

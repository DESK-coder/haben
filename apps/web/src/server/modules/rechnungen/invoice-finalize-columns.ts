import type { Invoice } from "./invoices.ts";
import { exemptRule } from "./invoice-tax.ts";

// Spalten, die das Festschreiben einer Rechnung setzt (invoice-finalize.ts)

/**
 * Verfahrensspalten beim Festschreiben. Ab #853 mindern Storno und Korrektur bereits Vereinnahmtes erst mit der
 * Rückzahlung; der Trigger invoices_reduction_rule verlangt das Kennzeichen. Ab #1312 zählen Rechnungen über § 4 und
 * Ausfuhr in Kz 48 bzw. 43 im Zeitraum der Leistung (Trigger invoices_exempt_rule).
 */
export function procedureColumns(invoice: Invoice) {
  return {
    advanceType: invoice.advanceType,
    advanceAccounting: invoice.advanceAccounting,
    replacesInvoiceId: invoice.replacesInvoiceId,
    reductionRule: invoice.kind === "rechnung" ? null : ("rueckgewaehr" as const),
    exemptRule: exemptRule(invoice),
  };
}

export function documentReference(invoice: Pick<Invoice, "number" | "issueDate" | "documentType"> | null | undefined) {
  if (!invoice?.number) return null;
  const { number, issueDate, documentType } = invoice;
  return { number, issueDate, ...(documentType ? { documentType } : {}) };
}

import { schema } from "../../db/index.ts";
import { attachmentStore, type Attachment } from "./attachment-store.ts";
import { InvoiceError } from "./invoice-error.ts";
import { lockDraft } from "./invoice-drafts.ts";

/**
 * Zusätzliche Anhänge an Ausgangsrechnungen (#272): PDF-Dateien wie Stundenzettel oder Leistungsnachweise, die mit der
 * Rechnung verschickt werden. Hinzufügen und Entfernen nur im Entwurf; beim Festschreiben sperrt die Datenbank sie mit
 * der Rechnung (invoice_attachments_locked, 0125). Die Logik teilen sich Rechnungen und Angebote (attachment-store.ts).
 * Eine Rechnungskorrektur übernimmt die Anhänge der Rechnung in ihren Entwurf (gleiche Dateien, neue Zeilen).
 * Das Rechnungsbild bleibt unverändert; ins XML (bei ZUGFeRD im PDF) kommen sie nur mit „Anhänge in die E-Rechnung“ (e-rechnung-unterlagen.ts, #1279).
 */

export type InvoiceAttachment = Attachment;
export { attachmentFileIssue, attachmentFileProblem, attachmentFilename, removeFiles, storeAttachmentFile, unusedFiles } from "./attachment-store.ts";

const store = attachmentStore({
  kind: "rechnung",
  table: schema.invoiceAttachments,
  owner: schema.invoiceAttachments.invoiceId,
  ownerValues: (invoiceId) => ({ invoiceId }),
  lockDraft: (tx, invoiceId) => lockDraft(tx, invoiceId),
  fail: (message) => new InvoiceError(message),
  perOwner: "je Rechnung",
  ofOwner: "zu dieser Rechnung",
});

export const listInvoiceAttachments = store.list;
export const addInvoiceAttachment = store.add;
export const removeInvoiceAttachment = store.remove;
export const loadInvoiceAttachment = store.load;
/** Dateien der Anhänge einer Rechnung, bevor sie gelöscht wird (Entwurf löschen) */
export const attachmentFiles = store.files;
export const attachmentsForMail = store.forMail;
/** Übernimmt die Anhänge einer Rechnung in den Entwurf ihrer Rechnungskorrektur, in dessen Transaktion (#2166) */
export const copyInvoiceAttachments = store.copy;
/** Hängt Dateien, die schon im Speicher liegen, in einer laufenden Transaktion an (Stundennachweis beim Festschreiben, #417) */
export const attachStoredToInvoice = store.attachStored;

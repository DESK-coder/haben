import { listInvoiceAttachments } from "./attachments.ts";
import { withDraftVersion } from "./draft-version.ts";
import { getInvoice } from "./invoices.ts";
import { listQuoteAttachments } from "./quote-attachments.ts";
import { getQuote } from "./quotes-read.ts";

// Detailseiten von Rechnung und Angebot: Beleg und Anhänge mit dem Stand, zu dem beide gehören (draft-version.ts)

/** Rechnung mit ihren Anhängen; `version` nur im Entwurf */
export async function invoiceWithVersion(id: string) {
  const { version, result } = await withDraftVersion("rechnung", id, async () => ({
    found: await getInvoice(id),
    attachments: await listInvoiceAttachments(id),
  }));
  return { ...result, version: result.found?.invoice.status === "draft" ? version : null };
}

/** Angebot mit seinen Anhängen; `version` nur im Entwurf */
export async function quoteWithVersion(id: string) {
  const { version, result } = await withDraftVersion("angebot", id, async () => ({ found: await getQuote(id), attachments: await listQuoteAttachments(id) }));
  return { ...result, version: result.found?.quote.status === "draft" ? version : null };
}

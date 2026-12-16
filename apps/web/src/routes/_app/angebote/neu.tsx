import { createFileRoute } from "@tanstack/react-router";
import { InvoiceEditor } from "../../../components/InvoiceEditor.tsx";
import { getNewQuote } from "../../../server/functions/quotes.ts";

export const Route = createFileRoute("/_app/angebote/neu")({
  loader: () => getNewQuote(),
  head: () => ({ meta: [{ title: "Neues Angebot · Haben" }] }),
  component: NewQuotePage,
});

function NewQuotePage() {
  const data = Route.useLoaderData();
  return <InvoiceEditor kontext={data.kontext} kind="angebot" initial={{ ...data.draft, paymentTermDays: 0, format: "zugferd" }} />;
}

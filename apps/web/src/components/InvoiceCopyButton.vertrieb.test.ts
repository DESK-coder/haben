import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-start", () => ({ useServerFn: () => async () => ({}) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => {}, Link: () => null }));
vi.mock("../lib/use-bereich.ts", () => ({ useBereichAktiv: () => true }));
vi.mock("../server/functions/invoices.ts", () => ({ copyInvoiceAsDraft: {}, copyInvoiceAsReplacementDraft: {} }));
vi.mock("../server/functions/quotes.ts", () => ({ copyQuoteFn: {} }));
const { useInvoiceCopy } = await import("./InvoiceCopyButton.tsx");
const { VertriebContext } = await import("../lib/use-rolle.tsx");

let onCopy: unknown;
function Probe() {
  onCopy = useInvoiceCopy({ id: "x", kind: "rechnung", variant: null }, { busy: false, run: async () => true });
  return null;
}

describe("Kopieren für „vertrieb“ (#607)", () => {
  it("bietet bei einem Rechnungsentwurf kein Kopieren an (copyInvoiceAsDraft ist nur für den Inhaber)", () => {
    renderToStaticMarkup(createElement(VertriebContext, { value: true }, createElement(Probe)));
    expect(onCopy).toBeNull();
  });
});

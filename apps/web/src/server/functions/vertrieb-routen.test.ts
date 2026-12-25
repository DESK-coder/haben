import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: "postgres://x:x@127.0.0.1:1/x",
    BETTER_AUTH_SECRET: "x".repeat(40),
    BETTER_AUTH_URL: "http://localhost:4200",
    HABEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  });
});
const user = { id: "u", role: "vertrieb", name: "V" };
const load = vi.fn(async () => null);
const pdf = vi.fn(async () => null);
vi.mock("@tanstack/react-start", async (o) => ({
  ...(await o<object>()),
  createServerFn: () => {
    const kette = { middleware: () => kette, validator: () => kette, handler: (fn: unknown) => fn };
    return kette;
  },
}));
vi.mock("@tanstack/react-router", async (o) => ({ ...(await o<object>()), createFileRoute: () => (options: unknown) => ({ options }) }));
vi.mock("../lese-route.ts", () => ({ lesend: (h: (a: unknown, u: unknown) => unknown) => (args: unknown) => h(args, user) }));
vi.mock("../rollen.ts", async (o) => ({ ...(await o<object>()), requireUser: async () => user }));
vi.mock("../modules/rechnungen/index.ts", async (o) => ({
  ...(await o<object>()),
  loadInvoiceAttachment: load,
  invoiceDraftPdf: pdf,
  listQuotes: async () => [],
  quotesSentByMail: async () => new Set(),
}));
vi.mock("../modules/mail/index.ts", async (o) => ({ ...(await o<object>()), quotesSentByMail: async () => new Set() }));
vi.mock("../modules/archiv/index.ts", async (o) => ({ ...(await o<object>()), listImportedQuotes: async () => [{ id: "alt" }] }));

const id = "123e4567-e89b-42d3-a456-426614174000";
const get = async (route: unknown) =>
  (route as { options: { server: { handlers: { GET: (a: unknown) => Promise<Response> } } } }).options.server.handlers.GET({
    request: new Request("http://x/"),
    params: { id },
  });

describe("Routen begrenzen „vertrieb“ (#607)", () => {
  beforeEach(() => vi.clearAllMocks());
  it("Anhang-Route liefert „vertrieb“ nur Anhänge von Entwürfen", async () => {
    await get((await import("../../routes/api/rechnungsanhang/$id.ts")).Route);
    expect(load).toHaveBeenCalledWith(id, { nurEntwuerfe: true });
  }, 60_000);
  it("Entwurfs-PDF kürzt für „vertrieb“ die IBAN", async () => {
    await get((await import("../../routes/api/entwurf/rechnung.$id.ts")).Route);
    expect(pdf).toHaveBeenCalledWith(id, { ibanGekuerzt: true });
  }, 60_000);
  it("„vertrieb“ sieht keine importierten Angebote aus dem Archiv", async () => {
    const { getQuotes } = await import("./quotes.ts");
    expect(await (getQuotes as unknown as (a: unknown) => Promise<unknown[]>)({ context: { user } })).toEqual([]);
  }, 60_000);
});

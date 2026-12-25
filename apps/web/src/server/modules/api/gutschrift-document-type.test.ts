import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";

/* #3744: GET /rechnungen und /rechnungen/{id} nennen die Belegart; `kind` bleibt, damit bestehende Anbindungen weiterlaufen */
describe.skipIf(!testDatabaseUrl)("REST-API: Belegart einer übernommenen Gutschrift (Postgres, #3744)", () => {
  let sql: postgres.Sql;
  let api: typeof import("./index.ts");
  let token: string;
  const actor = "test-user";
  const ids = {} as Record<"gutschrift" | "rechnung", string>;

  beforeAll(async () => {
    sql = await setupTestDb();
    api = await import("./index.ts");
    const mcp = await import("../mcp/index.ts");
    const rechnungen = await import("../rechnungen/index.ts");
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber')`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, iban, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY', 'DE89370400440532013000', 'soll', 'SKR03')`;
    const [kunde] =
      await sql`insert into contacts (name, is_customer, strasse, plz, ort) values ('Printshop Nord GmbH', true, 'Hafenweg 3', '20457', 'Hamburg') returning id`;
    for (const [art, number] of [
      ["gutschrift", "GS-2026-12"],
      ["rechnung", "SHOP-1042"],
    ] as const) {
      const angaben = {
        number,
        issueDate: "2026-10-02",
        dueDate: "2026-10-16",
        contactId: kunde!.id as string,
        taxes: [{ rate: 1900 as const, net: 10_000, tax: 1_900 }],
      };
      const pdf = new TextEncoder().encode(`%PDF-1.7\n% ${number}\n`);
      ids[art] = (await rechnungen.adoptForeignInvoice(actor, { ...angaben, art }, pdf, kleinunternehmerStand)).id;
    }
    await mcp.setMcpEnabled(actor, true);
    ({ token } = await mcp.createMcpToken({ name: "Webshop", days: 30, scopes: ["rechnungen:lesen"] }, new Date(), actor));
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function get(path: string) {
    const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, { headers: { Authorization: `Bearer ${token}` } }));
    expect(response.status).toBe(200);
    return response.json();
  }

  it("steht in der Liste und bei der einzelnen Rechnung", async () => {
    const { data } = (await get("/rechnungen")) as { data: { id: string; kind: string; documentType: string | null }[] };
    expect(Object.fromEntries(data.map((r) => [r.id, [r.kind, r.documentType]]))).toEqual({
      [ids.gutschrift]: ["rechnung", "gutschrift"],
      [ids.rechnung]: ["rechnung", null],
    });
    expect(await get(`/rechnungen/${ids.gutschrift}`)).toMatchObject({ kind: "rechnung", documentType: "gutschrift" });
    expect(await get(`/rechnungen/${ids.rechnung}`)).toMatchObject({ kind: "rechnung", documentType: null });
  });
});

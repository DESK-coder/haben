import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/* PATCH /kontakte/{id}, während jemand denselben Kontakt in Haben speichert (#3989) */

describe.skipIf(!testDatabaseUrl)("REST-API: Kontakt ändert sich während des PATCH (Postgres, #3989)", () => {
  type Stammdaten = typeof import("../stammdaten/index.ts");
  let api: typeof import("./index.ts");
  let stammdaten: Stammdaten;
  let sql: postgres.Sql;
  let token: string;
  let id: string;
  const actor = "test-user";
  const vorher = { name: "Beispiel GmbH", strasse: "Hafenweg 3", plz: "20457", ort: "Hamburg", email: "alt@beispiel.example" };

  async function call(method: string, path: string, body?: object) {
    const response = await api.handleApiRequest(
      new Request(`http://localhost:3000/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, json: await response.json() };
  }

  const wartende = (n: number) =>
    vi.waitFor(async () => {
      const [row] = await sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
      expect(row!.n).toBe(n);
    }, 5_000);

  /** Der PATCH liest den Kontakt und wartet; davor in der Schlange steht `inHaben` und schreibt zuerst */
  async function waehrend(inHaben: () => Promise<unknown>, body: object) {
    let mensch!: Promise<unknown>;
    let patch!: ReturnType<typeof call>;
    await sql.begin(async (tx) => {
      await tx`select id from contacts where id = ${id} for update`;
      mensch = inHaben();
      await wartende(1);
      patch = call("PATCH", `/kontakte/${id}`, body);
      await wartende(2);
    });
    await mensch;
    return patch;
  }

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber')`;
    api = await import("./index.ts");
    stammdaten = await import("../stammdaten/index.ts");
    const mcp = await import("../mcp/index.ts");
    await mcp.setMcpEnabled(actor, true);
    token = (await mcp.createMcpToken({ name: "Auftragsverwaltung", days: 30, scopes: ["kontakte:schreiben"] }, new Date(), actor)).token;
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate contact_versions, contacts cascade`;
    const response = await call("POST", "/kontakte", vorher);
    expect(response.status, JSON.stringify(response.json)).toBe(201);
    id = response.json.id;
  });

  it("behält, was jemand in Haben geändert hat, und setzt nur die genannten Felder", async () => {
    const { CONTACT_DEFAULTS } = await import("./contacts-schemas.ts");
    const inHaben = { ...vorher, strasse: "Neuer Weg 9", email: "neu@beispiel.example", iban: "DE89370400440532013000" };
    const response = await waehrend(() => stammdaten.updateContact(actor, id, { ...CONTACT_DEFAULTS, ...inHaben }), { telefon: "+49 40 123456" });
    // Version 3: angelegt, in Haben gespeichert, PATCH; der erste Versuch hat nichts geschrieben
    expect(response).toMatchObject({ status: 200, json: { ...inHaben, telefon: "+49 40 123456", version: 3 } });
  }, 15_000);

  it("meldet 404, wenn jemand den Kontakt inzwischen gelöscht hat", async () => {
    const response = await waehrend(() => stammdaten.deleteContact(actor, id), { telefon: "+49 40 123456" });
    expect(response).toMatchObject({ status: 404, json: { error: { code: "not_found" } } });
  }, 15_000);
});

it("nennt nach drei Versuchen den Kontakt, nicht einen Entwurf (#3989)", async () => {
  const { repeatWhenDraftChanged } = await import("./draft-changed.ts");
  const response = await repeatWhenDraftChanged(async () => null, "Der Kontakt")({} as import("./http.ts").ApiRequest);
  expect(response).toMatchObject({
    status: 409,
    body: { error: { code: "conflict", message: expect.stringMatching(/^Der Kontakt wurde.*mehrmals geändert/) } },
  });
});

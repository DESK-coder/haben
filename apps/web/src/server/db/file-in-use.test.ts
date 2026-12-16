import { randomBytes } from "node:crypto";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../test-db.ts";

describe.skipIf(!testDatabaseUrl)("Dateiverweise im Speicher (Postgres)", () => {
  let sql: postgres.Sql;
  let files: typeof import("./file-in-use.ts");
  let db: typeof import("./index.ts");

  beforeAll(async () => {
    sql = await setupTestDb();
    files = await import("./file-in-use.ts");
    db = await import("./index.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  it("kennt jede SHA-256-Spalte im Schema: als Verweis auf eine Datei im Speicher oder als Hash ohne Datei", async () => {
    const rows = await sql<{ spalte: string }[]>`
      select table_name || '.' || column_name as spalte from information_schema.columns
      where table_schema = 'public' and column_name like '%sha256%'`;
    const verweise = files.FILE_REFERENCES.map((r) => `${r.table}.${r.column}`);
    expect(rows.map((r) => r.spalte).sort()).toEqual([...verweise, ...Object.keys(files.HASHES_WITHOUT_FILE)].sort());
  });

  it("zählt bei der Vorschau nur Rechnungs-PDFs im Dateispeicher und keine PDF-Spalten im Altbestand", async () => {
    const inline = randomBytes(32).toString("hex");
    const datei = randomBytes(32).toString("hex");
    const [kontakt] = await sql`insert into contacts (name) values ('Kunde') returning id`;
    await sql`insert into invoices (contact_id, issue_date, due_date, net, tax, gross, pdf, pdf_sha256)
      values (${kontakt!.id}, '2026-03-01', '2026-03-15', 100, 19, 119, ${Buffer.from("%PDF-1.7")}, ${inline}),
             (${kontakt!.id}, '2026-03-01', '2026-03-15', 100, 19, 119, null, ${datei})`;
    const hashes = await files.referencedHashes(db.db);
    expect(hashes.has(datei)).toBe(true);
    expect(hashes.has(inline)).toBe(false);
  });

  it("zählt Auftrags-PDFs aus dem Umzug als Nutzung, damit das Löschen eines Belegs mit derselben Datei sie nicht entfernt", async () => {
    const sha256 = randomBytes(32).toString("hex");
    await sql.begin(async (tx) => {
      // Ohne den Auftrag und seinen Import: Fremdschlüssel greifen wie bei einem Replikat nicht
      await tx`set local session_replication_role = replica`;
      await tx`insert into legacy_order_files (order_id, filename, mime_type, sha256, size, origin)
        values (gen_random_uuid(), 'AB-1001.pdf', 'application/pdf', ${sha256}, 1, 'manuell')`;
    });
    expect(await db.db.transaction((tx) => files.fileInUse(tx, sha256))).toBe(true);
    expect(await db.db.transaction((tx) => files.fileInUse(tx, randomBytes(32).toString("hex")))).toBe(false);
  });
});

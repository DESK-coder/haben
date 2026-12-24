import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { LexofficeImportProgress } from "../../db/schema.ts";
import { setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * progressSaver drosselt über `updated_at` am Lauf: Die Datenbank schreibt nur, wenn das letzte Speichern länger als eine
 * Sekunde her ist, mit `force` immer.
 */

const fortschritt = (imported = 0): LexofficeImportProgress => ({
  phase: "belege",
  contacts: 0,
  contactsLinked: 0,
  listed: 0,
  imported,
  skipped: 0,
  files: 0,
  failed: [],
});

describe.skipIf(!testDatabaseUrl)("progressSaver (Postgres)", () => {
  let sql: postgres.Sql;
  let umzug: typeof import("./umzug-lauf.ts");
  let db: typeof import("../../db/index.ts").db;

  beforeAll(async () => {
    sql = await setupTestDb();
    umzug = await import("./umzug-lauf.ts");
    ({ db } = await import("../../db/index.ts"));
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await sql`delete from lexoffice_imports`;
  });

  /** Ein laufender Lauf, zuletzt vor `vorMs` gespeichert */
  async function lauf(vorMs: number, status = "laeuft"): Promise<string> {
    const [row] = await sql<{ id: string }[]>`insert into lexoffice_imports (status, progress, source, updated_at)
      values (${status}, ${JSON.stringify(fortschritt())}::jsonb, 'lexoffice', now() - make_interval(secs => ${vorMs / 1000})) returning id`;
    return row!.id;
  }

  const gespeichert = async (id: string) => {
    const [row] = await sql<{ progress: LexofficeImportProgress }[]>`select progress from lexoffice_imports where id = ${id}`;
    return row!.progress.imported;
  };

  it("schreibt, wenn das letzte Speichern länger als eine Sekunde her ist, danach erst wieder nach einer Sekunde", async () => {
    const id = await lauf(5_000);
    const progress = fortschritt();
    const save = umzug.progressSaver(db, id, progress);
    progress.imported = 1;
    await save();
    expect(await gespeichert(id)).toBe(1);
    progress.imported = 2;
    await save();
    expect(await gespeichert(id)).toBe(1);
  });

  it("schreibt nicht, wenn ein anderer Teil des Laufs gerade gespeichert hat", async () => {
    const id = await lauf(0);
    await umzug.progressSaver(db, id, fortschritt(4))();
    expect(await gespeichert(id)).toBe(0);
  });

  it("schreibt mit force sofort", async () => {
    const id = await lauf(0);
    const progress = fortschritt(3);
    await umzug.progressSaver(db, id, progress)(true);
    expect(await gespeichert(id)).toBe(3);
  });

  it("drosselt je Lauf, nicht über alle Läufe", async () => {
    // Nur ein Lauf darf laufen (lexoffice_imports_one_running); progressSaver fragt den Stand nicht ab
    const [a, b] = [await lauf(5_000), await lauf(5_000, "fertig")];
    await umzug.progressSaver(db, a, fortschritt(1))();
    await umzug.progressSaver(db, b, fortschritt(2))();
    expect([await gespeichert(a), await gespeichert(b)]).toEqual([1, 2]);
  });

  it("ergänzt den Fortschritt mit vorher, bevor er geschrieben wird", async () => {
    const id = await lauf(5_000);
    const progress = fortschritt();
    await umzug.progressSaver(db, id, progress, () => {
      progress.imported = 7;
    })();
    expect(await gespeichert(id)).toBe(7);
  });

  /** Text aus der Quelle, den Postgres nicht speichert: Nullbyte und halbes Surrogatpaar, daneben ein ganzes */
  const unspeicherbar = (): LexofficeImportProgress => ({ ...fortschritt(), failed: [{ lexofficeId: "1", number: "R\u0000-\ud800", message: "📦 \udc00" }] });
  const bereinigt = [{ lexofficeId: "1", number: "R-\ufffd", message: "📦 \ufffd" }];

  it("speichert auch Text aus der Quelle, den Postgres so nicht nimmt", async () => {
    const id = await lauf(5_000);
    await umzug.progressSaver(db, id, unspeicherbar())(true);
    const [row] = await sql`select progress from lexoffice_imports where id = ${id}`;
    expect(row!.progress.failed).toEqual(bereinigt);
  });

  it("schließt den Lauf auch mit solchem Text ab, in Fortschritt und Fehler", async () => {
    const id = await lauf(5_000);
    await umzug.finish(id, unspeicherbar(), "fehler", "a\u0000b");
    const [row] = await sql`select status, error, progress from lexoffice_imports where id = ${id}`;
    expect([row!.status, row!.error, row!.progress.failed]).toEqual(["fehler", "ab", bereinigt]);
  });
});

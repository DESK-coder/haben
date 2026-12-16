import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/**
 * Review #2324: Ein gespeicherter Schlüssel, der sich nicht mehr entschlüsseln lässt (HABEN_ENCRYPTION_KEY gewechselt,
 * Datenbank in eine neue Instanz eingespielt), darf Belegliste, Upload und Einstellungen nicht lahmlegen; die Doku sagt
 * dann „neu eintragen“, und dafür muss die Einstellungsseite laden.
 */
describe.skipIf(!testDatabaseUrl)("Schlüssel der KI-Auslesung mit anderem HABEN_ENCRYPTION_KEY (Postgres)", () => {
  let key: typeof import("./extraction-key.ts");
  let extraction: typeof import("./extraction.ts");
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = await setupTestDb();
    for (const name of ["ANTHROPIC_API_KEY", "EXTRACTION_PROVIDER", "EXTRACTION_BASE_URL"]) delete process.env[name];
    key = await import("./extraction-key.ts");
    extraction = await import("./extraction.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate extraction_key, audit_log cascade`;
  });

  it("ein unlesbarer Schlüssel gilt als nicht hinterlegt, statt jede Abfrage scheitern zu lassen", async () => {
    // Chiffrat mit einem anderen Schlüssel: IV und Tag passen nicht zum HABEN_ENCRYPTION_KEY dieser Instanz
    const fremd = Buffer.alloc(60, 7);
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', 'test-user', true)`;
      await tx`insert into extraction_key (id, ciphertext) values (1, ${fremd})`;
    });

    await expect(extraction.extractionAvailable()).resolves.toBe(false);
    await expect(extraction.extractionSettings()).resolves.toMatchObject({ provider: null, keyEditable: true });
    // Ein neuer Schlüssel ersetzt den unlesbaren
    await key.saveExtractionKey("test-user", "sk-ant-api03-neu");
    await expect(extraction.extractionAvailable()).resolves.toBe(true);
  });
});

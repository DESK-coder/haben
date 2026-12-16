import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/**
 * Anthropic-Schlüssel aus den Einstellungen: verschlüsselt gespeichert, im Änderungsprotokoll ohne den Schlüssel, und die
 * Auslesung nutzt ihn, solange die Umgebung keinen Anbieter vorgibt (der Vorrang selbst: extraction-config.test.ts).
 */
describe.skipIf(!testDatabaseUrl)("Schlüssel der KI-Auslesung (Postgres)", () => {
  let key: typeof import("./extraction-key.ts");
  let extraction: typeof import("./extraction.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  const SCHLUESSEL = "sk-ant-api03-test_geheim-1";

  beforeAll(async () => {
    sql = await setupTestDb();
    // Die Tests laufen ohne Anbieter in der Umgebung, wie eine frische Instanz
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

  it("speichert den Schlüssel nur verschlüsselt und protokolliert Eintragen, Ersetzen und Entfernen ohne ihn", async () => {
    await key.saveExtractionKey(actor, `  ${SCHLUESSEL}  `);
    const [row] = await sql`select ciphertext from extraction_key`;
    expect(Buffer.from(row!.ciphertext).toString("latin1")).not.toContain("test_geheim");
    expect(await key.loadExtractionKey()).toBe(SCHLUESSEL);

    await key.saveExtractionKey(actor, "sk-ant-api03-test_geheim-2");
    expect(await key.loadExtractionKey()).toBe("sk-ant-api03-test_geheim-2");
    await key.deleteExtractionKey(actor);
    expect(await key.loadExtractionKey()).toBeNull();

    const audit = await sql`select action, coalesce(new_value, old_value)::text as data from audit_log where table_name = 'extraction_key' order by id`;
    expect(audit.map((a) => a.action)).toEqual(["INSERT", "UPDATE", "DELETE"]);
    for (const { data } of audit) {
      expect(data).not.toContain("test_geheim");
      expect(data).not.toContain("ciphertext");
    }
  });

  it("lehnt alles ab, was kein Anthropic-Schlüssel ist, und speichert dann nichts", async () => {
    for (const falsch of ["", "sk-proj-openai", "sk-ant-mit leerzeichen", `sk-ant-${"x".repeat(500)}`]) {
      await expect(key.saveExtractionKey(actor, falsch)).rejects.toThrow();
    }
    expect(await key.loadExtractionKey()).toBeNull();
  });

  it("schaltet die Auslesung mit Claude ein und wieder aus; die Einstellungen nennen die Herkunft, nie den Schlüssel", async () => {
    expect(await extraction.extractionAvailable()).toBe(false);
    expect(await extraction.extractionSettings()).toMatchObject({ provider: null, source: null, keyEditable: true });

    await key.saveExtractionKey(actor, SCHLUESSEL);
    expect(await extraction.extractionAvailable()).toBe(true);
    const settings = await extraction.extractionSettings();
    expect(settings).toMatchObject({ provider: "anthropic", source: "einstellungen", keyEditable: true, keySet: true });
    expect(JSON.stringify(settings)).not.toContain("test_geheim");

    await key.deleteExtractionKey(actor);
    expect(await extraction.extractionAvailable()).toBe(false);
  });
});

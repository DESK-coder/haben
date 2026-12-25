import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { firma } from "./test-liquiditaet.ts";

/*
 * Der Zeitplaner fragt stündlich nach der Momentaufnahme (#2539): Steht die der Woche schon, rechnet Haben die Vorschau
 * nicht noch einmal. Eigene Datei, weil sie die Vorschau zum Zählen umhüllt.
 */

vi.mock(import("./vorschau.ts"), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, liquiditaetsvorschau: vi.fn(original.liquiditaetsvorschau) };
});

describe.skipIf(!testDatabaseUrl)("Momentaufnahmen: Wochenprüfung (Postgres)", () => {
  let sql: postgres.Sql;
  let runDueMomentaufnahme: typeof import("./index.ts").runDueMomentaufnahme;
  let liquiditaetsvorschau: typeof import("./vorschau.ts").liquiditaetsvorschau;

  beforeAll(async () => {
    sql = await setupTestDb();
    ({ runDueMomentaufnahme } = await import("./index.ts"));
    ({ liquiditaetsvorschau } = await import("./vorschau.ts"));
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  it("rechnet die Vorschau nur einmal je Woche", async () => {
    await firma(sql, { kontenrahmen: "SKR03", versteuerung: "ist" });
    const [giro] = await sql<
      { id: string }[]
    >`insert into bank_accounts (name, purpose, iban) values ('Giro', 'geschaeft', 'DE02100100100006820101') returning id`;
    await sql`insert into bank_imports (bank_account_id, filename, sha256, format, period_from, period_to, closing_balance, added, skipped)
      values (${giro!.id}, 'g.csv', ${"0".repeat(64)}, 'camt', '2026-11-01', '2026-11-15', 1000000, 1, 0)`;
    for (const tag of ["2026-11-16", "2026-11-16", "2026-11-18", "2026-11-22"]) await runDueMomentaufnahme(tag);
    expect(liquiditaetsvorschau).toHaveBeenCalledTimes(1);
  }, 60_000);
});

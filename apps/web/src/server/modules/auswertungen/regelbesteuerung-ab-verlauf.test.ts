import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

describe.skipIf(!testDatabaseUrl)("Regelbesteuerung ab aus dem gemeinsamen Verlauf (Postgres, #2843)", () => {
  let sql: postgres.Sql;
  const heute = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());

  beforeAll(async () => {
    sql = await setupTestDb();
  }, 30_000);
  afterAll(async () => {
    await sql?.end();
  });
  beforeEach(async () => {
    await leeren(sql)`truncate company, vat_returns, audit_log, audit_chain cascade`;
  });

  it("prüft auch die Randtage eines Quartals und liefert dessen Ende samt Art", async () => {
    await sql`insert into vat_returns (year, month, status) values (2024, 42, 'sent'), (2024, 7, 'draft')`;
    const tag = (datum: string) => sql`select datum::text, art from haben_regelbesteuerung_festgehalten(${datum}, ${datum})`;
    const aprilBisJuni = [{ datum: "2024-06-30", art: "eine gesendete Voranmeldung" }];
    expect(await tag("2024-03-31")).toEqual([]);
    expect(await tag("2024-04-01")).toEqual(aprilBisJuni);
    expect(await tag("2024-06-30")).toEqual(aprilBisJuni);
    expect(await tag("2024-07-01")).toEqual([]);
  });

  it("hält nur Wechsel und Berichtigungen in Kettenfolge fest, auch in derselben Transaktion an der App vorbei", async () => {
    const { kleinunternehmerStand } = await import("../stammdaten/kleinunternehmer-verlauf.ts");
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', 'test:wechsel', true)`;
      await tx`insert into company (id) values (1)`;
      await tx`update company set name = 'Test'`;
      await tx`update company set kleinunternehmer = true`;
      await tx`update company set firmendaten_gespeichert_at = now()`;
      await tx`update company set kleinunternehmer = false, regelbesteuerung_ab = '2024-05-01'`;
      await tx`update company set regelbesteuerung_ab = '2024-03-01'`;
    });
    expect((await kleinunternehmerStand()).aenderungen).toEqual([
      { date: heute, value: true },
      { date: "2024-05-01", value: false, ab: true },
      { date: "2024-03-01", value: false, ab: true },
    ]);
    expect(
      await sql`select effective_date::text, actor from kleinunternehmer_changes c
      join audit_log a on a.table_name = 'kleinunternehmer_changes' and a.row_id = c.id::text order by a.seq`,
    ).toEqual([
      { effective_date: heute, actor: "test:wechsel" },
      { effective_date: "2024-05-01", actor: "test:wechsel" },
      { effective_date: "2024-03-01", actor: "test:wechsel" },
    ]);
    expect(
      await sql`select a.table_name, a.new_value->>'regelbesteuerung_ab' as ab from kleinunternehmer_changes c
      join audit_log a on a.seq = c.id order by c.id`,
    ).toEqual([
      { table_name: "company", ab: null },
      { table_name: "company", ab: "2024-05-01" },
      { table_name: "company", ab: "2024-03-01" },
    ]);
    expect(await sql`select * from haben_integrity_problems()`).toEqual([]);
  });

  it("behält die vor der Einrichtung benutzte Vorgabe bei Bestätigung und Neuanlage genau einmal", async () => {
    await sql`insert into company (id) values (1)`;
    await sql`insert into vat_returns (year, month, status) values (2024, 6, 'sent')`;
    await sql`update company set firmendaten_gespeichert_at = now()`;
    await sql`delete from company`;
    await sql`insert into company (id, firmendaten_gespeichert_at) values (1, now())`;
    expect(await sql`select c.kleinunternehmer, a.action from kleinunternehmer_changes c join audit_log a on a.seq = c.id`).toEqual([
      { kleinunternehmer: false, action: "INSERT" },
    ]);
  });

  it("behält bei erneuter technischer Anlage eine schon vor der ersten Einrichtung verwendete Vorgabe bei", async () => {
    await sql`insert into company (id) values (1)`;
    await sql`insert into vat_returns (year, month, status) values (2024, 6, 'sent')`;
    await sql`update company set kleinunternehmer = true`;
    await sql`delete from company`;
    await sql`insert into company (id) values (1)`;
    const { kleinunternehmerHistory } = await import("../stammdaten/kleinunternehmer-verlauf.ts");
    expect((await kleinunternehmerHistory())(heute)).toBe(false);
  });

  it("sperrt den Verlauf gegen Ändern, Löschen und Leeren", async () => {
    await sql`insert into company (id, kleinunternehmer) values (1, true)`;
    await expect(sql`insert into kleinunternehmer_changes (id, effective_date, kleinunternehmer, explicit_date)
      select max(seq), '2024-01-01', false, true from audit_log`).rejects.toMatchObject({ code: "23514" });
    await expect(sql`update kleinunternehmer_changes set effective_date = '2000-01-01'`).rejects.toMatchObject({ code: "23514" });
    await expect(sql`delete from kleinunternehmer_changes`).rejects.toMatchObject({ code: "23514" });
    await expect(sql`truncate kleinunternehmer_changes`).rejects.toMatchObject({ code: "23514" });
    expect(await sql`select effective_date::text from kleinunternehmer_changes`).toEqual([{ effective_date: heute }]);
  });
});

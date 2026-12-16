import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../test-db.ts";
import { AUDIT_TABLES, readDatabaseAccess } from "./roles.ts";

/**
 * Audit-Log, Kopf der Kette und Siegel schreibt bei getrennten Rollen nur der Trigger, nie die App-Anmeldung selbst
 * (drizzle/0455_audit_nur_trigger.sql, grantApplicationAccess in roles.ts).
 */
describe.skipIf(!testDatabaseUrl)("App-Anmeldung schreibt Audit-Log und Siegel nur über Trigger (Postgres)", () => {
  let admin: postgres.Sql;
  let app: postgres.Sql;
  const appRole = `audit_trigger_app_${process.pid}`;
  let appUrl: string;
  const rollback = new Error("nur zurückgerollte Probe");
  // Rechte wie im Betrieb: der echte Migrationsstart mit getrennter Eigentümerverbindung (grantApplicationAccess)
  const migrate = () =>
    spawnSync(process.execPath, [fileURLToPath(new URL("./migrate.ts", import.meta.url))], {
      env: { ...process.env, DATABASE_URL: appUrl, MIGRATION_DATABASE_URL: testDatabaseUrl! },
      encoding: "utf-8",
      timeout: 60_000,
    });

  beforeAll(async () => {
    admin = await setupTestDb();
    await admin`create role ${admin(appRole)} login password 'audit-trigger-probe' nosuperuser nocreatedb nocreaterole`;
    const url = new URL(testDatabaseUrl!);
    url.username = appRole;
    url.password = "audit-trigger-probe";
    appUrl = url.toString();
    const child = migrate();
    expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(0);
    app = postgres(appUrl, { max: 1, onnotice: () => {} });
    await app`select set_config('haben.actor', 'audit-trigger-probe', false)`;
    await app`insert into company (id, name, kontenrahmen) values (1, 'Probe-Firma', 'SKR03') on conflict (id) do nothing`;
  }, 90_000);

  afterAll(async () => {
    await app?.end();
    if (!admin) return;
    await admin`drop owned by ${admin(appRole)}`;
    await admin`drop role if exists ${admin(appRole)}`;
    await admin.end();
  });

  const neueBuchung = async (tx: postgres.TransactionSql) => {
    const [row] = await tx`insert into journal_entries (date, description, source_type, source_id, kontenrahmen)
      values ('2026-01-10', 'Probe', 'manuell', gen_random_uuid(), 'SKR03') returning id`;
    await tx`insert into journal_lines (entry_id, account, debit, credit)
      values (${row!.id}, '4920', 10000, 0), (${row!.id}, '1200', 0, 10000)`;
    return row!.id as string;
  };

  it("lehnt einen direkten Eintrag ins Audit-Log ab", async () => {
    // Ohne Änderung an Daten, mit erfundenem Akteur und Inhalt: die Kette hängt ihn als gültiges Glied an.
    await expect(
      app.begin(async (tx) => {
        await tx`insert into audit_log (actor, table_name, row_id, action, old_value, new_value)
          values ('user:erfunden', 'vat_returns', gen_random_uuid()::text, 'DELETE', '{"zahllast": 1}'::jsonb, null)`;
        throw rollback;
      }),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("erlaubt Änderungen am Kleinunternehmer-Verlauf nur über die Firmendaten", async () => {
    await expect(
      app.begin(async (tx) => {
        await tx`update company set kleinunternehmer = true`;
        expect(await tx`select kleinunternehmer from kleinunternehmer_changes`).toEqual([{ kleinunternehmer: true }]);
        await expect(
          tx.savepoint(
            (probe) => probe`insert into kleinunternehmer_changes (id, effective_date, kleinunternehmer, explicit_date)
            select max(seq), '2024-01-01', false, true from audit_log`,
          ),
        ).rejects.toMatchObject({ code: "42501" });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it("lehnt ein Siegel ab, das nicht die Festschreibung schreibt", async () => {
    // Ein vorab eingetragenes Siegel blockiert sonst die spätere Festschreibung (seals_row) oder täuscht eine vor.
    await expect(
      app.begin(async (tx) => {
        const entry = await neueBuchung(tx);
        await tx`insert into seals (table_name, row_id, columns, digest) values ('journal_entries', ${entry}, '{}'::jsonb, 'erfunden')`;
        throw rollback;
      }),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it.each([
    ["insert", "seals"],
    ["insert", "kleinunternehmer_changes"],
    ["delete", "audit_log"],
    ["update", "audit_chain"],
  ] as const)(
    "bricht den Start ab, wenn PUBLIC %s auf %s hat",
    async (privilege, table) => {
      // Den Revoke trifft nur das Recht der App-Rolle selbst; gegen PUBLIC schützt allein die Meldung.
      await admin.unsafe(`grant ${privilege} on public.${table} to public`);
      try {
        const child = migrate();
        expect(child.status).toBe(1);
        expect(`${child.stdout}\n${child.stderr}`).toContain(
          "Die Anmeldung kann Audit-Log, Kopf der Kette, Siegel oder Kleinunternehmer-Verlauf direkt schreiben.",
        );
      } finally {
        await admin.unsafe(`revoke ${privilege} on public.${table} from public`);
      }
      expect(migrate().status).toBe(0);
    },
    90_000,
  );

  it("entzieht ein eigenes TRUNCATE-Recht der App-Rolle, statt den Start abzulehnen", async () => {
    await admin`grant truncate on public.seals to ${admin(appRole)}`;
    try {
      const child = migrate();
      expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(0);
    } finally {
      await admin`revoke truncate on public.seals from ${admin(appRole)}`;
    }
  }, 90_000);

  it("meldet das Recht, eine Triggerfunktion mit Eigentümerrechten an eigene Tabellen zu hängen", async () => {
    // Über eine andere Rolle entzieht grantApplicationAccess es nicht; dann bricht der Start ab.
    const group = `audit_trigger_gruppe_${process.pid}`;
    await admin`create role ${admin(group)} nologin`;
    try {
      await admin`grant execute on function haben_audit() to ${admin(group)}`;
      await admin`grant ${admin(group)} to ${admin(appRole)}`;
      expect((await readDatabaseAccess(app)).problems).toContain(
        "Die Anmeldung kann Triggerfunktionen mit den Rechten des Eigentümers an eigene Tabellen hängen.",
      );
    } finally {
      await admin`revoke execute on function haben_audit() from ${admin(group)}`;
      await admin`drop role ${admin(group)}`;
    }
    expect(await readDatabaseAccess(app)).toMatchObject({ restricted: true, problems: [] });
  });

  // Tiefenverteidigung: TEMP entzieht grantApplicationAccess und prüft es beim Start. Erhält die Rolle es danach
  // (Betreiber), darf eine temporäre Tabelle weder die Tabellen der Triggerfunktionen überdecken noch selbst eine
  // Triggerfunktion mit Eigentümerrechten auslösen.
  describe("mit nachträglich gewährtem TEMP", () => {
    let database: string;

    beforeAll(async () => {
      database = new URL(testDatabaseUrl!).pathname.slice(1);
      await admin`grant temporary on database ${admin(database)} to ${admin(appRole)}`;
    });

    afterAll(async () => {
      await admin`alter table public.audit_log enable trigger audit_log_append_only`;
      await admin`revoke temporary on database ${admin(database)} from ${admin(appRole)}`;
    });

    /** Ein abgelehnter Versuch ist das sichere Ergebnis; geprüft wird danach am Bestand. */
    async function versuch(statements: (tx: postgres.TransactionSql) => Promise<void>) {
      const probe = postgres(appUrl, { max: 1, onnotice: () => {} });
      try {
        await probe.begin(statements);
      } catch {
        // abgelehnt
      } finally {
        await probe.end();
      }
    }

    it("schreibt ins echte Audit-Log, auch mit einer gleichnamigen temporären Tabelle", async () => {
      const [contact] = await app`insert into contacts (name) values ('Kundin vorher') returning id`;
      await versuch(async (tx) => {
        await tx`select set_config('haben.actor', 'audit-trigger-probe', true)`;
        await tx`create temp table audit_log (actor text, table_name text, row_id text, action text, old_value jsonb,
          new_value jsonb) on commit drop`;
        await tx`update contacts set name = 'Kundin nachher' where id = ${contact!.id}`;
      });
      expect(await app`select name from contacts where id = ${contact!.id}`).toEqual([{ name: "Kundin nachher" }]);
      expect(await admin`select action from public.audit_log where table_name = 'contacts' and row_id = ${contact!.id}::text order by seq`).toEqual([
        { action: "INSERT" },
        { action: "UPDATE" },
      ]);
    });

    it("hängt keinen erfundenen Eintrag an die Kette", async () => {
      const erfunden = "6f1d7c1e-0000-4000-8000-000000000454";
      await versuch(async (tx) => {
        await tx`select set_config('haben.actor', 'user:erfunden', true)`;
        await tx`create temp table vat_returns (id uuid, zahllast bigint) on commit drop`;
        await tx`create trigger angriff after insert on pg_temp.vat_returns for each row execute function public.haben_audit()`;
        await tx`insert into pg_temp.vat_returns values (${erfunden}, 123456)`;
      });
      expect(await admin`select actor from public.audit_log where row_id = ${erfunden}`).toEqual([]);
    });

    it("trägt kein Siegel für einen offenen Beleg vorab ein", async () => {
      const [beleg] = await app`insert into documents (sha256, filename, mime_type, size)
        values ('angriff', 'opfer.pdf', 'application/pdf', 1) returning id`;
      await versuch(async (tx) => {
        await tx`create temp table documents (id uuid) on commit drop`;
        await tx`create trigger angriff after insert on pg_temp.documents for each row execute function public.haben_seal()`;
        await tx`insert into pg_temp.documents values (${beleg!.id})`;
      });
      expect(await admin`select genesis from public.seals where row_id = ${beleg!.id}`).toEqual([]);
      await app.begin(async (tx) => {
        await tx`select set_config('haben.actor', 'audit-trigger-probe', true)`;
        await tx`update documents set locked_at = now() where id = ${beleg!.id}`;
      });
      expect(await admin`select genesis from public.seals where row_id = ${beleg!.id}`).toEqual([{ genesis: false }]);
    });

    it("setzt den Kopf der Kette nicht auf einen erfundenen Hash", async () => {
      await versuch(async (tx) => {
        await tx`create temp table kopf (seq bigint, row_hash bytea) on commit drop`;
        await tx`create trigger angriff after insert on pg_temp.kopf for each row execute function public.haben_audit_chain_head()`;
        await tx`insert into pg_temp.kopf select max(seq), decode(repeat('ab', 32), 'hex') from public.audit_log`;
      });
      expect(await admin`select (select hash from audit_chain where id = 1) = (select row_hash from audit_log order by seq desc limit 1) as passt`).toEqual([
        { passt: true },
      ]);
    });

    it("führt keinen Code der App-Sitzung mit den Rechten des Eigentümers aus", async () => {
      // to_jsonb(NEW) in haben_audit nimmt den Cast eines eigenen Typs; ein Cast braucht eine nicht volatile Funktion.
      await versuch(async (tx) => {
        await tx`create type pg_temp.boese as enum ('x')`;
        await tx.unsafe(`create function pg_temp.boese_ddl() returns void language plpgsql as $f$
          begin execute 'alter table public.audit_log disable trigger audit_log_append_only'; end $f$`);
        await tx.unsafe(`create function pg_temp.boese_json(pg_temp.boese) returns json language plpgsql stable as $f$
          begin perform pg_temp.boese_ddl(); return '"x"'::json; end $f$`);
        await tx.unsafe(`create function pg_temp.boese_jsonb(pg_temp.boese) returns jsonb language plpgsql stable as $f$
          begin perform pg_temp.boese_ddl(); return '"x"'::jsonb; end $f$`);
        await tx.unsafe("create cast (pg_temp.boese as json) with function pg_temp.boese_json(pg_temp.boese)");
        await tx.unsafe("create cast (pg_temp.boese as jsonb) with function pg_temp.boese_jsonb(pg_temp.boese)");
        await tx`create temp table contacts (id uuid, wert pg_temp.boese) on commit drop`;
        await tx`create trigger angriff after insert on pg_temp.contacts for each row execute function public.haben_audit()`;
        await tx`insert into pg_temp.contacts values (gen_random_uuid(), 'x')`;
      });
      expect(await admin`select tgenabled from pg_trigger where tgname = 'audit_log_append_only'`).toEqual([{ tgenabled: "O" }]);
    });
  });

  it("behält Suchpfad und Eigentümerrechte, auch wenn eine Migration eine Triggerfunktion neu anlegt", async () => {
    // CREATE OR REPLACE FUNCTION setzt SECURITY DEFINER und SET zurück; der Sollbestand übernähme das stillschweigend.
    const functions = await admin<{ name: string; definer: boolean; config: string[] | null; source: string }[]>`
      select p.proname as name, p.prosecdef as definer, p.proconfig as config, p.prosrc as source from pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.prorettype = 'trigger'::regtype order by p.proname`;
    expect(functions.length).toBeGreaterThan(0);
    expect(functions.filter((f) => !f.config?.includes("search_path=public, pg_temp")).map((f) => f.name)).toEqual([]);
    // Wer in diese Tabellen schreibt, steht im Quelltext; plpgsql trägt keine Abhängigkeiten in den Katalog ein
    const writes = new RegExp(String.raw`\b(insert\s+into|update|delete\s+from)\s+(public\.)?"?(${AUDIT_TABLES.join("|")})\b`, "i");
    const writers = functions.filter((f) => writes.test(f.source)).map((f) => f.name);
    expect(writers).toEqual(expect.arrayContaining(["haben_audit", "haben_audit_chain_head", "haben_seal"]));
    expect(functions.filter((f) => f.definer).map((f) => f.name)).toEqual(writers);
  });
});

import { frischeDatenbank } from "../../apps/web/src/server/db/frische-datenbank.ts";
import { pruefeListe } from "../../apps/web/src/server/db/pruefliste.ts";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ergaenzen, definition, eintraege, anmelden, anmeldungen, pruefliste } from "./pruefliste.ts";
import { sollbestand } from "./regel.ts";

const start = definition(["bisher"]);
const a = definition(["bisher", "allocation_files"]);
const b = definition(["kleinunternehmer_changes", "bisher"]);
const vorher = "SELECT 1;\n--> statement-breakpoint\n-- Liste ergänzen\n";
const nachher = "\n--> statement-breakpoint\nSELECT 2;\n";

it("erzeugt die anfängliche Liste ausschließlich aus den angemeldeten Namen", () => {
  expect(anmelden(start, anmeldungen("zweite,erste"))).toBe(`CREATE OR REPLACE FUNCTION haben_audited_append_only_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['bisher',
    'erste',
    'zweite']
$$;`);
  expect(() => anmelden(start, ["bisher"])).toThrow("Duplikate");
});

it("ergibt in beiden Reihenfolgen dieselbe Liste und bewahrt das SQL davor und danach", () => {
  const ab = ergaenzen(start, a, vorher + b + nachher, ["kleinunternehmer_changes"]);
  const ba = ergaenzen(start, b, vorher + a + nachher, ["allocation_files"]);
  expect(ab).toBe(ba);
  expect(ab).toBe(`${vorher}CREATE OR REPLACE FUNCTION haben_audited_append_only_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['allocation_files',
    'bisher',
    'kleinunternehmer_changes']
$$;${nachher}`);
});

it("stoppt bei doppelter, fehlender, entfernter oder nicht angemeldeter Tabelle", () => {
  for (const pr of [
    start,
    definition(["allocation_files"]),
    definition(["bisher", "allocation_files", "dritte"]),
    a.replace("'bisher'", "'bisher','bisher'"),
  ]) {
    expect(() => ergaenzen(start, b, pr, ["allocation_files"])).toThrow();
  }
  expect(() => ergaenzen(start, a, a, ["allocation_files"])).toThrow();
  expect(() => ergaenzen(start, definition(["andere"]), a, ["allocation_files"])).toThrow();
  for (const wert of ["", "a,a", "A", "a,", "a';", "eins zwei", "a".repeat(64)]) expect(() => anmeldungen(wert)).toThrow();
});

it("akzeptiert ausschließlich den festgelegten Funktionskörper in einem eigenen Schritt", () => {
  for (const pr of [
    a.replace("IMMUTABLE", "STABLE"),
    a.replace("SELECT ARRAY", "SELECT 2; SELECT ARRAY"),
    a.replace("'bisher'", "current_user"),
    `${a} SELECT 3;`,
    `${a}\n--> statement-breakpoint\n${a}`,
  ]) {
    expect(() => ergaenzen(start, b, pr, ["allocation_files"])).toThrow();
  }
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("Prüfliste mit PostgreSQL", () => {
  it("berechnet die erwarteten Hashes unabhängig vom eingespielten SQL auch für das bisherige Format", async () => {
    const sql = readFileSync("apps/web/drizzle/0482_bilanzbeginn_schutz.sql", "utf8");
    const [ist] = await eintraege(sql);
    expect(ist).toMatchObject({
      sourceHash: "a0838d311c7c332b36932bf6efefa6a44f579afb7dd63cbfae7dade93ce65a47",
      definitionHash: "61e5656f361ec3046711870a9e0d0e085b981637a6f232cdfa778724221aea57",
    });
  }, 30000);
  it("löst nur den benannten Eintrag auf und erkennt weitere Funktionskonflikte und einen abweichenden Stand", async () => {
    const [basis, links, rechts, beide] = await eintraege(start, a, b, definition(["allocation_files", "bisher", "kleinunternehmer_changes"]));
    const inv = (fn: unknown, hash = "alt") =>
      JSON.stringify({ triggers: [], sealedTables: [], defaults: [], functions: [fn, { name: "andere", sourceHash: hash }] });
    const alt = inv(basis),
      main = inv(links),
      pr = inv(rechts);
    const plan = await pruefliste(start, a, b, ["kleinunternehmer_changes"], [alt, main, pr]);
    const richtig = inv(beide);
    expect(() => plan.pruefen(() => richtig)).not.toThrow();
    expect(() => plan.pruefen(() => main)).toThrow("Sollbestand");
    await expect(pruefliste(start, a, b, ["kleinunternehmer_changes"], [alt, pr, pr])).rejects.toThrow("Inventar");
    await expect(pruefliste(start, a, b, ["kleinunternehmer_changes"], [alt, inv(links, "main"), inv(rechts, "pr")])).rejects.toThrow("andere");
    expect(() =>
      sollbestand(
        () => alt,
        () => main,
        () => pr,
      ),
    ).toThrow("Auf beiden");
  }, 30000);
});

it.skipIf(!process.env.TEST_DATABASE_URL)(
  "verlangt für die eingetragene Tabelle beide aktiven Trigger",
  async () => {
    await frischeDatenbank(async (sql) => {
      await sql.unsafe(start);
      await sql`create table bisher(id int)`;
      await sql`create function haben_append_only() returns trigger language plpgsql as $$ begin return new; end $$`;
      await sql`create function haben_audit() returns trigger language plpgsql as $$ begin return new; end $$`;
      await expect(pruefeListe(sql, [])).rejects.toThrow("Append-only");
      await sql`create trigger sperre before update or delete on bisher for each row execute function haben_append_only()`;
      await expect(pruefeListe(sql, [])).rejects.toThrow("Audit-Trigger");
      await sql`create trigger protokoll after insert on bisher for each row execute function haben_audit()`;
      expect(await pruefeListe(sql, [])).toEqual(["bisher"]);
      await sql`create schema beispiel`;
      await sql`set search_path = beispiel, public`;
      await sql.unsafe(definition(["abweichend"]));
      expect(await pruefeListe(sql, [])).toEqual(["bisher"]);
      await sql`reset search_path`;
      await sql`create table weitere(id int)`;
      await sql`create trigger sperre before update or delete on weitere for each row execute function haben_append_only()`;
      await sql`alter table weitere disable trigger sperre`;
      await expect(pruefeListe(sql, [])).rejects.toThrow("Append-only");
      await sql`alter table weitere enable replica trigger sperre`;
      await expect(pruefeListe(sql, [])).rejects.toThrow("Append-only");
      await sql`drop table weitere`;
      await sql`alter table bisher disable trigger protokoll`;
      await expect(pruefeListe(sql, [])).rejects.toThrow("Audit-Trigger");
    });
  },
  30000,
);

it.skipIf(!process.env.TEST_DATABASE_URL)(
  "verlangt eine vollständige Sperre und ein Audit für jede eingefügte Zeile",
  async () => {
    await frischeDatenbank(async (sql) => {
      await sql.unsafe(start);
      await sql`create table bisher(id int, betrag int)`;
      await sql`create function haben_append_only() returns trigger language plpgsql as $$ begin raise exception 'gesperrt'; end $$`;
      await sql`create function haben_audit() returns trigger language plpgsql as $$ begin return new; end $$`;
      await sql`create trigger protokoll after insert on bisher for each row execute function haben_audit()`;
      await sql`create trigger sperre before update of id or delete on bisher for each row execute function haben_append_only()`;
      await sql`insert into bisher values (1, 50)`;
      await sql`update bisher set betrag = 100`;
      await expect.soft(pruefeListe(sql, [])).rejects.toThrow("Append-only");
      await sql`create or replace trigger sperre before update or delete on bisher for each row when (old.betrag > 0) execute function haben_append_only()`;
      await expect.soft(pruefeListe(sql, [])).rejects.toThrow("Append-only");
      await sql`create or replace trigger sperre before update or delete on bisher for each row execute function haben_append_only()`;
      await sql`create or replace trigger protokoll after insert on bisher for each row when (new.betrag > 0) execute function haben_audit()`;
      await expect(pruefeListe(sql, [])).rejects.toThrow("Audit-Trigger");
    });
  },
  30000,
);

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { testDatabaseUrl } from "../test-db.ts";

const MIGRATIONS = fileURLToPath(new URL("../../../drizzle", import.meta.url));

/** Leere Datenbank dieses Workers, damit der Test den Bestand vor einem Update selbst anlegen kann. */
export async function migrationsDb() {
  if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL fehlt");
  const name = decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1));
  const admin = postgres(process.env.TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    await admin`drop database if exists ${admin(name)} with (force)`;
    await admin`create database ${admin(name)}`;
  } finally {
    await admin.end();
  }
  return postgres(testDatabaseUrl, { max: 1, onnotice: () => {} });
}

/** Nur das Journal kürzen. Die SQL-Dateien bleiben dieselben, die großen Snapshots braucht der Migrator nicht. */
function vorbereiten(folder: string, tag: string) {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS, "meta", "_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const index = journal.entries.findIndex((e) => e.tag === tag);
  if (index < 0) throw new Error(`Migration ${tag} fehlt`);
  const entries = journal.entries.slice(0, index);
  mkdirSync(join(folder, "meta"));
  writeFileSync(join(folder, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const e of entries) symlinkSync(join(MIGRATIONS, `${e.tag}.sql`), join(folder, `${e.tag}.sql`));
}

export async function migrieren(sql: postgres.Sql, bisVor?: string) {
  if (!bisVor) return migrate(drizzle(sql), { migrationsFolder: MIGRATIONS });
  const folder = mkdtempSync(join(tmpdir(), "haben-migrationen-"));
  try {
    vorbereiten(folder, bisVor);
    await migrate(drizzle(sql), { migrationsFolder: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

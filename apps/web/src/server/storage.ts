import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { dateispeicher, type Speichereintrag } from "@speicherstadt/gobd-kern/dateispeicher";
import { lockFileCleanup } from "./db/file-in-use.ts";
import type { Tx } from "./db/index.ts";
import { env } from "./env.ts";

export { sha256Of, type Speichereintrag } from "@speicherstadt/gobd-kern/dateispeicher";
export { type DocumentKind, sniff } from "@speicherstadt/gobd-kern/dateityp";

/** Belegdateien liegen unveränderlich unter ihrem SHA-256: <DOCUMENTS_DIR>/ab/abcdef… */
const speicher = dateispeicher({ verzeichnis: () => env().DOCUMENTS_DIR, bezeichnung: "Belegdatei" });

/** Wenn die aufrufende Transaktion nicht bereits den Hash sperrt, hält sie die geteilte Sperre gegen das Aufräumen. */
export async function storeFile(bytes: Uint8Array, tx?: Tx): Promise<string> {
  if (tx) await lockFileCleanup(tx, "store");
  return speicher.speichern(bytes);
}

export const loadFile = speicher.laden;
export const removeFile = speicher.entfernen;
export const checkFiles = speicher.pruefenAlle;

/** Beim Hochladen vergeht zwischen Speichern und Verknüpfen Zeit. Frühestens nach 24 Stunden gilt eine Datei als verwaist. */
const GRACE_PERIOD = 24 * 60 * 60 * 1000;

/** Auf temporäre Dateien verweist nie ein Datensatz, auch wenn der Hash im Namen zu einem Beleg gehört. */
export async function* orphanFiles(used: Pick<ReadonlySet<string>, "has">, now: Date) {
  const before = now.getTime() - GRACE_PERIOD;
  for await (const entry of speicher.auflisten()) {
    if (entry.geaendert.getTime() < before && (entry.art === "rest" || !used.has(entry.sha256))) yield entry;
  }
}

/** Unter der Sperre nochmals prüfen: Seit dem Auflisten kann der Eintrag verschwunden oder neu geschrieben worden sein. */
export async function removeOrphan(entry: Speichereintrag): Promise<boolean> {
  const sha256 = entry.art === "datei" ? entry.sha256 : entry.name.slice(0, 64);
  const dir = dirname(speicher.pfad(sha256));
  const path = join(dir, entry.art === "datei" ? entry.sha256 : entry.name);
  try {
    if (!(await lstat(dir)).isDirectory()) return false;
    const current = await lstat(path);
    if (!current.isFile() || current.mtime.getTime() !== entry.geaendert.getTime() || current.size !== entry.groesse) return false;
    if (entry.art === "datei") await speicher.entfernen(entry.sha256);
    else await speicher.restEntfernen(entry.name);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

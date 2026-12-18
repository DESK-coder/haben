import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/** Der WISO-Kontaktimport liest die Spalten an festen Zeichenpositionen aus der Ausgabe von pdftotext -layout. */
const run = promisify(execFile);
const TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 20 * 1024 * 1024;

export async function wisoPageTexts(pdf: Uint8Array, maxPages: number) {
  const dir = await mkdtemp(join(tmpdir(), "haben-wiso-")).catch(() => null);
  if (!dir) return null;
  try {
    const input = join(dir, "beleg.pdf");
    await writeFile(input, pdf);
    // Eine Seite mehr lesen als erlaubt: so zeigt sich, ob das PDF länger ist
    const { stdout } = await run("pdftotext", ["-layout", "-enc", "UTF-8", "-f", "1", "-l", String(maxPages + 1), input, "-"], {
      timeout: TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT,
      encoding: "utf8",
    });
    // pdftotext schließt jede Seite mit einem Seitenvorschub ab
    const pages = stdout.split("\f");
    if (pages.at(-1)?.trim() === "") pages.pop();
    return { pages: pages.slice(0, maxPages), truncated: pages.length > maxPages };
  } catch {
    // Ohne pdftotext, bei beschädigten oder geschützten PDFs; die Ausgabe bleibt draußen, sie enthält Beleginhalt
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

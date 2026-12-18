import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/*
 * Ganzer Text eines PDFs für die Suche (#2160): pdftotext aus poppler-utils als eigener Prozess, ohne
 * Lage und Layout, denn die Suche braucht nur die Wörter in Lesereihenfolge. Höchstens MAX_SEITEN Seiten und MAX_BYTES
 * Text je Datei; was darüber liegt, fehlt in der Suche (`gekuerzt`).
 */

const run = promisify(execFile);
const TIMEOUT_MS = 60_000;

export const MAX_SEITEN = 50;
export const MAX_BYTES = 1_000_000;

/** Unter so vielen Buchstaben und Ziffern hat das PDF keinen brauchbaren Text: ein Scan mit Stempel oder Seitenzahl */
const MIN_ZEICHEN = 40;

export interface PdfVolltext {
  /** null: keine Textebene (Scan), beschädigt oder geschützt */
  text: string | null;
  gekuerzt: boolean;
}

/** Ohne pdftotext oder beschreibbares Temp-Verzeichnis bleibt das PDF für den nächsten Lauf offen. */
export type PdfZuVolltext = (pdf: Uint8Array) => Promise<PdfVolltext | "werkzeug-fehlt" | "kein-platz">;

export const pdfVolltext: PdfZuVolltext = async (pdf) => {
  // Eigenes Verzeichnis (0700), danach gelöscht: der Text ist Beleginhalt
  const dir = await mkdtemp(join(tmpdir(), "haben-volltext-")).catch(() => null);
  if (!dir) return "werkzeug-fehlt";
  try {
    const input = join(dir, "beleg.pdf");
    try {
      await writeFile(input, pdf);
    } catch (error) {
      // Eine kleinere Datei kann noch passen, sobald die angefangene Kopie gelöscht ist.
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOSPC" || code === "EDQUOT" || code === "EFBIG" ? "kein-platz" : "werkzeug-fehlt";
    }
    // Eine Seite mehr lesen als erlaubt: so zeigt sich, ob das PDF länger ist
    const { stdout } = await run("pdftotext", ["-enc", "UTF-8", "-f", "1", "-l", String(MAX_SEITEN + 1), input, "-"], {
      timeout: TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      encoding: "utf8",
    });
    return volltextAusAusgabe(stdout);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "werkzeug-fehlt";
    // Beschädigt, geschützt oder zu langsam: kein Text; die Ausgabe bleibt draußen, sie enthält Beleginhalt
    return { text: null, gekuerzt: false };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Text aus der Ausgabe von pdftotext: Seiten trennt ein Seitenvorschub, Leerraum wird zu einem Leerzeichen */
export function volltextAusAusgabe(ausgabe: string): PdfVolltext {
  const seiten = ausgabe.split("\f");
  if (seiten.at(-1)?.trim() === "") seiten.pop();
  const zuVieleSeiten = seiten.length > MAX_SEITEN;
  // PostgreSQL speichert kein NUL in text
  const text = seiten.slice(0, MAX_SEITEN).join(" ").replaceAll("\0", "").replace(/\s+/g, " ").trim();
  if ((text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < MIN_ZEICHEN) return { text: null, gekuerzt: false };
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= MAX_BYTES) return { text, gekuerzt: zuVieleSeiten };
  // Am Ende kein halbes Zeichen: Der Decoder macht daraus U+FFFD, das fällt mit weg
  const gekuerzt = new TextDecoder().decode(bytes.subarray(0, MAX_BYTES)).replace(/�$/, "");
  return { text: gekuerzt, gekuerzt: true };
}

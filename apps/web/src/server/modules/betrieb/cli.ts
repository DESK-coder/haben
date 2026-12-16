import { parseArgs } from "node:util";

/**
 * Befehl `haben` im Image (Wrapper /usr/local/bin/haben, gebaut mit `bun build` im Containerfile):
 *
 *   haben status          Version, ERiC, letzte Sicherung und Speicher
 *   haben status --json   dasselbe als JSON mit dem Zeichen der Firma, für deploy/instanzen/haben-instanzen.ts
 *   haben kennzeichen     das Logo der Firma als Bytes nach stdout (#1036)
 *   haben dateien-aufraeumen    verwaiste Dateien anzeigen oder löschen (#2834)
 */
const HILFE = `Aufruf: haben status [--json]
        haben kennzeichen > logo.png
        haben dateien-aufraeumen [--loeschen]`;

function argumente(): { befehl: string | undefined; json: boolean; loeschen: boolean; hilfe: boolean } | null {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      options: { loeschen: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
      allowPositionals: true,
    });
    if (positionals.length > 1) return null;
    if (values.json && positionals[0] !== "status") return null;
    if (values.loeschen && positionals[0] !== "dateien-aufraeumen") return null;
    return {
      befehl: positionals[0],
      json: values.json === true,
      loeschen: values.loeschen === true,
      hilfe: values.help === true || positionals[0] === "hilfe",
    };
  } catch {
    return null;
  }
}

/** Nur der Fehlercode, auch aus dem Fehler, den Drizzle um den von postgres legt: die Meldungen enthalten Verbindungsangaben */
function datenbankFehler(text: string, error: unknown): void {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  console.error(`${text}; ist die Datenbank erreichbar?${typeof code === "string" ? ` (${code})` : ""}`);
  process.exitCode = 1;
}

const args = argumente();
if (args?.hilfe) {
  console.log(HILFE);
} else if (args?.befehl === "status") {
  // Erst hier: Die Datenbank prüft beim Laden die Umgebung, Hilfe und Aufruffehler gehen auch ohne
  const { closeDatabase } = await import("../../db/index.ts");
  const { betriebsStatus, statusAlsText } = await import("./status.ts");
  try {
    const status = await betriebsStatus();
    console.log(args.json ? JSON.stringify(status) : statusAlsText(status));
  } catch (error) {
    datenbankFehler("Der Stand konnte nicht gelesen werden", error);
  } finally {
    await closeDatabase();
  }
} else if (args?.befehl === "kennzeichen") {
  const { closeDatabase } = await import("../../db/index.ts");
  const { kennzeichenAusgeben } = await import("./kennzeichen.ts");
  try {
    process.exitCode = await kennzeichenAusgeben(process.stdout, (text) => console.error(text));
  } catch (error) {
    datenbankFehler("Das Logo konnte nicht gelesen werden", error);
  } finally {
    await closeDatabase();
  }
} else if (args?.befehl === "dateien-aufraeumen") {
  const { closeDatabase } = await import("../../db/index.ts");
  const { dateienAufraeumen } = await import("./dateien-aufraeumen.ts");
  try {
    process.exitCode = await dateienAufraeumen(args.loeschen);
  } catch (error) {
    datenbankFehler("Aufräumen abgebrochen. Prüfe den Zugriff auf den Dokumentenspeicher", error);
  } finally {
    await closeDatabase();
  }
} else {
  console.error(HILFE);
  process.exitCode = 2;
}

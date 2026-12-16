import { test } from "@playwright/test";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANDERE_FIRMEN, appDatabaseUrlFuer, FIRMEN_VIELE_PORT, habenFirmen } from "./durchlaeufe.ts";
import { serverEnvironment } from "./server-env.ts";

export const PRODUKTNAME = "Steuerkanzlei Mecklenburg-Vorpommern – Buchhaltungssoftware für Kleinunternehmen";

/** Zweiter Server im Durchlauf „firmen“ mit Suchfeld und eigener Marke. */
export function firmenServer() {
  const command = process.env.E2E_SERVER_COMMAND;
  const adresse = `http://localhost:${FIRMEN_VIELE_PORT}`;
  const viele = [ANDERE_FIRMEN[0]!, ...Array.from({ length: 19 }, (_, i) => ({ name: `Filiale ${i + 1}`, url: `https://filiale${i + 1}.example.de` }))];
  let server: ChildProcess;
  let ordner: string;

  test.skip(!command, "nur gegen den gebauten Server (E2E_SERVER_COMMAND)");

  test.beforeAll(async () => {
    ordner = mkdtempSync(join(tmpdir(), "haben-marke-"));
    writeFileSync(
      join(ordner, "betreiber.toml"),
      `[marke]
produktname = "${PRODUKTNAME}"

[darstellung]
theme = "graphit"
modus = "system"

[[links]]
name = "Zum Kundenportal"
url = "https://portal.example/"
position = "before"
open = "same-tab"

[[links]]
name = "Hilfeseite"
url = "https://hilfe.example/"

[[links]]
name = "Archiv der Kanzlei"
url = "https://archiv.example/"
open = "frame"
`,
    );
    writeFileSync(
      join(ordner, "betreiber.css"),
      `:root { --nav: #14324a; --nav-ink: #e3f2ff; }
       :root[data-mode="light"] { --link: #006666; --accent: #0b6e99; --accent-fg: #ffffff; }
       :root[data-mode="dark"] { --link: #80eeee; --accent: #5cc8f2; --accent-fg: #0c0d10; }`,
    );
    for (const name of ["symbol", "zeichen-auf-hell", "zeichen-auf-dunkel"]) {
      writeFileSync(
        join(ordner, `${name}.svg`),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="#309080"/></svg>',
      );
    }
    // exec: kill() trifft den Server selbst, nicht nur die Shell
    server = spawn("sh", ["-c", `exec ${command}`], {
      stdio: ["ignore", "pipe", "pipe"],
      env: serverEnvironment({
        ...process.env,
        DATABASE_URL: appDatabaseUrlFuer("firmen", "firmen-viele"),
        PORT: String(FIRMEN_VIELE_PORT),
        BETTER_AUTH_URL: adresse,
        BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "e2e-geheimnis-mindestens-zweiunddreissig-zeichen",
        HABEN_ENCRYPTION_KEY: process.env.HABEN_ENCRYPTION_KEY ?? Buffer.alloc(32, 7).toString("base64"),
        HABEN_SCHEDULER: "off",
        HABEN_SETUP_CODE: "e2e-einrichtungscode",
        HABEN_BETREIBER_DIR: ordner,
        HABEN_FIRMEN: habenFirmen(adresse, viele),
      }),
    });
    // In der CI ist der Server nach wenigen Sekunden da, gelegentlich aber nicht nach 30 (Ursache offen): mehr Zeit,
    // und die Ausgabe des Servers steht in der Fehlermeldung, falls er trotzdem nicht hochkommt
    let ausgabe = "";
    const mitschreiben = (teil: Buffer) => (ausgabe = (ausgabe + teil.toString()).slice(-4_000));
    server.stdout?.on("data", mitschreiben);
    server.stderr?.on("data", mitschreiben);
    const ende = Date.now() + 60_000;
    while (Date.now() < ende) {
      if (server.exitCode !== null || server.signalCode !== null) {
        throw new Error(`Server beendet (${server.exitCode ?? server.signalCode}):\n${ausgabe}`);
      }
      // Mit Zeitgrenze: Eine hängende Anfrage verbrauchte sonst die ganze Wartezeit
      const antwort = await fetch(`${adresse}/login`, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
      if (antwort && antwort.status < 500) return;
      await new Promise((weiter) => setTimeout(weiter, 250));
    }
    throw new Error(`Server unter ${adresse} nach 60 s nicht erreichbar:\n${ausgabe}`);
  });

  test.afterAll(() => {
    server?.kill("SIGKILL");
    if (ordner) rmSync(ordner, { recursive: true, force: true });
  });

  return adresse;
}

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bodyLimitMiddleware } from "./server/body-limit.ts";
import { startInstance } from "./start.ts";

describe("Einbindung der Schutzschichten in start.ts", () => {
  it("die Größenprüfung läuft als erste Request-Middleware, vor CSRF-Prüfung und Antwort-Headern", async () => {
    const { requestMiddleware } = await startInstance.getOptions();
    expect(requestMiddleware).toHaveLength(3);
    // Vor allem anderen: Danach liest der Server den Body der Server Function
    expect(requestMiddleware![0]).toBe(bodyLimitMiddleware);
  });

  it("die Antworten bekommen frame-ancestors, die Permissions-Policy, Cache-Control und X-Robots-Tag", () => {
    const source = readFileSync(new URL("./start.ts", import.meta.url), "utf8");
    expect(source).toMatch(/withContentSecurityPolicy\(result\.response, /);
    expect(source).toMatch(/withRobotsTag\(withCacheControl\(withPermissionsPolicy\(response\)\)\)/);
  });
});

// Der Dev-Server liefert dem Browser start.ts samt allen statischen Importen, ohne das Tree-Shaking des Builds. Greift ein
// Modul darin auf ein `node:`-Modul zu, wirft es schon beim Laden, und keine Seite reagiert mehr.
describe("start.ts im Browser des Dev-Servers", () => {
  let server: ViteDevServer;
  const env = { ...process.env };

  beforeAll(async () => {
    // Eigener Cache und Routenbaum: Sonst löschte der Test die vorgebündelten Abhängigkeiten eines laufenden Dev-Servers
    // und schriebe in die versionierte routeTree.gen.ts
    const temp = mkdtempSync(join(tmpdir(), "haben-vite-"));
    server = await createServer({
      configFile: false,
      root: fileURLToPath(new URL("..", import.meta.url)),
      cacheDir: join(temp, "cache"),
      logLevel: "silent",
      plugins: [tanstackStart({ router: { generatedRouteTree: join(temp, "routeTree.gen.ts") } })],
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false },
    });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    // Das Plugin lädt apps/web/.env in process.env; andere Tests im selben Prozess sähen die Werte
    for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
    Object.assign(process.env, env);
  });

  /** Importketten aller Module, die der Browser ab `entry` statisch lädt; in node_modules geht es nicht weiter */
  async function browserImports(entry: string): Promise<string[]> {
    const { client } = server.environments;
    const chains = new Map([[entry, entry]]);
    // Die Schleife läuft auch über Einträge, die sie selbst ergänzt
    for (const [url, chain] of chains) {
      if (url.includes("__vite-browser-external") || url.includes("/node_modules/")) continue;
      await client.transformRequest(url);
      const module = await client.moduleGraph.getModuleByUrl(url);
      for (const imported of module?.importedModules ?? []) {
        if (!chains.has(imported.url)) chains.set(imported.url, `${chain} → ${imported.url}`);
      }
    }
    return [...chains.values()];
  }

  it("lädt weder Node-Module noch die Konfiguration des Servers", async () => {
    const chains = await browserImports("/src/start.ts");
    // Gegenprobe: Der Weg, über den env.ts früher mitkam, wird wirklich verfolgt
    expect(chains).toContain("/src/start.ts → /src/server/csrf.ts");
    expect(chains.filter((chain) => /__vite-browser-external|\/server\/env\.ts$/.test(chain))).toEqual([]);
  }, 60_000);
});

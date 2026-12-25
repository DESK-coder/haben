/** Angriffe auf fremde Daten: andere Instanzen, andere Basen und die einzelne Installation bleiben unberührt */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { VORLAGEN } from "../test-docker.ts";
import { pruefeQuadletName } from "./neu.ts";
import { umgebung } from "./test-podman.ts";

let t: ReturnType<typeof umgebung>;
beforeEach(() => {
  t = umgebung();
});
afterEach(() => t.aufraeumen());

const neu = (name: string, ...mehr: string[]) => t.lauf("neu", name, `${name}.example.de`, "--quadlets", "--version", "9.0.0", ...mehr);

// haben-firma1-system-smtp hieße system-smtp von firma1 und zugleich smtp von firma1-system
it.each([
  ["firma1", "firma1-system", "haben-firma1-system-smtp"],
  ["system", "system", "haben-system-smtp"],
])("loeschen %s nimmt kein fremdes Secret mit (%s)", async (geloescht, andere, secret) => {
  await neu(geloescht);
  // Beim Fall system ist es das Secret der einzelnen Installation; sonst gehört es nur dann jemandem, wenn neu gelang
  if (geloescht !== andere && (await neu(andere)).status !== 0) return;
  t.z.secrets.set(secret, "fremd");
  await t.lauf("sperren", geloescht);
  await t.lauf("export", geloescht, join(t.dir, "export"));
  await t.lauf("loeschen", geloescht, "--ja");
  expect(t.z.secrets.has(secret)).toBe(true);
});

it("lehnt jeden Namen ab, mit dem ein Secret oder Volume der Vorlagen zwei Instanzen gehören könnte", () => {
  const quelle = join(VORLAGEN, "quadlet");
  const text = readdirSync(quelle).map((d) => readFileSync(join(quelle, d), "utf8"));
  const enden = new Set(text.flatMap((s) => [...s.matchAll(/(?:Secret|Volume|VolumeName)=haben-([a-z-]+)/g)].map((m) => m[1] ?? "")));
  const doppelt = [...enden].flatMap((lang) => [...enden].filter((kurz) => lang.endsWith(`-${kurz}`)).map((kurz) => lang.slice(0, -kurz.length - 1)));
  expect(doppelt).toContain("system");
  for (const name of doppelt.flatMap((d) => [d, `firma1-${d}`])) expect(() => pruefeQuadletName(name), name).toThrow();
});

it("neu --basis übernimmt den gemeinsamen Caddy einer anderen Basis nicht", async () => {
  await neu("firma1");
  const vorher = t.unit("haben-proxy-caddy");
  const andere = ["--basis", join(t.dir, "andere"), "neu", "firma2", "firma2.example.de", "--quadlets", "--version", "9.0.0"];
  const r = await t.lauf(...andere);
  expect(t.unit("haben-proxy-caddy")).toBe(vorher);
  expect(r.stderr).toContain("--eigener-proxy");
  expect(t.dateien().filter((d) => d.includes("firma2"))).toEqual([]);
  expect((await t.lauf(...andere, "--eigener-proxy")).status).toBe(0);
  expect(t.unit("haben-proxy-caddy")).toBe(vorher);
});

it("ein gleichzeitiges neu für denselben Namen räumt Units und Schlüssel des anderen nicht weg", async () => {
  const ergebnisse = await Promise.all([neu("firma1"), neu("firma1")]);
  expect(ergebnisse.map((r) => r.status).toSorted()).toEqual([0, 1]);
  expect(t.dateien()).toContain("haben-firma1-app.container");
  expect(t.z.secrets.has("haben-firma1-encryption-key")).toBe(true);
});

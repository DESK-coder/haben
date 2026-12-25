/**
 * podman und systemctl --user für Instanzen mit Quadlets. Wie bei docker (ausfuehren.ts) geht aus der Shell nur eine
 * Positivliste mit; systemctl --user braucht davon XDG_RUNTIME_DIR, um den Dienstverwalter des Benutzers zu finden.
 */
import type { AusfuehrenOptionen, Ergebnis } from "../ausfuehren.ts";
import { abbrechen, type Kontext } from "../kontext.ts";

const DURCHGELASSEN = ["PATH", "HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "DBUS_SESSION_BUS_ADDRESS", "REGISTRY_AUTH_FILE"];

type Optionen = Pick<AusfuehrenOptionen, "eingabe" | "sichtbar"> & { env?: Record<string, string> };

async function aufrufen(k: Kontext, befehl: string[], { eingabe, sichtbar, env: zusatz }: Optionen): Promise<Ergebnis> {
  const env = { ...Object.fromEntries(DURCHGELASSEN.flatMap((key) => (k.shell[key] === undefined ? [] : [[key, k.shell[key]]]))), ...zusatz };
  // Bei --json gehört stdout dem Ergebnis
  const zeigen = sichtbar === true && !k.json;
  const r = await k.ausfuehren(befehl, { cwd: "/", env, eingabe, sichtbar: zeigen });
  if (sichtbar && !zeigen && r.code !== 0 && r.stderr.trim() !== "") k.fehler(r.stderr.trimEnd());
  return r;
}

export function podman(k: Kontext, args: string[], optionen: Optionen = {}): Promise<Ergebnis> {
  return aufrufen(k, ["podman", ...args], optionen);
}

export function systemctl(k: Kontext, args: string[]): Promise<Ergebnis> {
  // show wird gelesen, und reset-failed meldet jeden Dienst, der nicht gescheitert war
  return aufrufen(k, ["systemctl", "--user", ...args], { sichtbar: args[0] !== "show" && args[0] !== "reset-failed" });
}

/** Liest die geänderten Units ein; laufende Container bleiben, wie sie sind */
export async function unitsEinlesen(k: Kontext): Promise<void> {
  if ((await systemctl(k, ["daemon-reload"])).code !== 0) abbrechen("systemctl --user daemon-reload ist fehlgeschlagen; die Dateien sind schon geschrieben.");
}

/** Notify=healthy in haben-db.container und Quadlets mit mehreren Netzen brauchen Podman 5 */
export async function pruefePodman(k: Kontext): Promise<void> {
  const r = await podman(k, ["version", "--format", "{{.Client.Version}}"]);
  if (r.code !== 0) abbrechen("podman antwortet nicht; nichts angelegt.");
  if (Number(r.stdout.trim().split(".")[0]) < 5) abbrechen(`Quadlets brauchen Podman 5.0 oder neuer, installiert ist ${r.stdout.trim()}; nichts angelegt.`);
  if ((await systemctl(k, ["show", "--property=Version"])).code !== 0)
    abbrechen("systemctl --user antwortet nicht. Direkt als der Benutzer anmelden, dem die Instanzen gehören, nicht über su oder sudo; nichts angelegt.");
}

/** Ohne linger beendet systemd alle Instanzen, sobald sich der Benutzer abmeldet */
export async function warnenOhneLinger(k: Kontext): Promise<void> {
  const r = await aufrufen(k, ["loginctl", "show-user", String(process.getuid?.() ?? ""), "--property=Linger", "--value"], {});
  if (r.stdout.trim() === "no")
    k.fehler("Warnung: Ohne linger enden die Instanzen mit deiner Anmeldung und starten nicht beim Booten. Einschalten: loginctl enable-linger");
}

/** Namen aus `podman <art> ls`; bricht ab, wenn podman nicht antwortet */
export async function namen(k: Kontext, art: "volume" | "network" | "secret" | "container"): Promise<Set<string>> {
  const befehl = { volume: ["volume", "ls"], network: ["network", "ls"], secret: ["secret", "ls"], container: ["ps", "-a"] }[art];
  const r = await podman(k, [...befehl, "--format", art === "container" ? "{{.Names}}" : "{{.Name}}"]);
  if (r.code !== 0) abbrechen("podman antwortet nicht; nichts geändert.");
  return new Set(r.stdout.split("\n").flatMap((z) => (z.trim() === "" ? [] : [z.trim()])));
}

/** Über die Umgebung: Von der Standardeingabe nimmt podman secret create nur eine Pipe an, Bun.spawn gibt ihm ein Socket */
export async function secretAnlegen(k: Kontext, name: string, wert: string): Promise<boolean> {
  return (await podman(k, ["secret", "create", "--env=true", name, "HABEN_SECRET"], { env: { HABEN_SECRET: wert } })).code === 0;
}

/** Lädt nur, was fehlt: Ein fester Tag ändert sich nicht, und ein lokal gebautes Image bleibt. false beim ersten Fehler */
export async function bilderLaden(k: Kontext, images: string[]): Promise<boolean> {
  for (const image of new Set(images)) {
    if ((await podman(k, ["image", "exists", image])).code === 0) continue;
    if ((await podman(k, ["pull", image], { sichtbar: true })).code !== 0) return false;
  }
  return true;
}

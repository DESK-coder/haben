/**
 * Zustand einer Instanz aus systemd und dem Healthcheck von Podman. Quadlets starten mit --rm: Ein gestoppter Dienst hat
 * keinen Container mehr, deshalb sagt systemd, ob er läuft, und podman nur, ob er gesund ist.
 */
import type { Ergebnis } from "../ausfuehren.ts";
import { abbrechen, type Kontext } from "../kontext.ts";
import type { Lauf } from "../zustand.ts";
import { einheit } from "./ablage.ts";
import { podman, systemctl } from "./podman.ts";

/**
 * neustart: systemd startet den Dienst nach einem Absturz neu oder hat nach mehreren Versuchen aufgegeben. failed ohne
 * Neustart ist dagegen ein gestoppter Dienst, dessen Prozess auf SIGTERM mit einem Code ungleich 0 endete.
 */
export async function lauf(k: Kontext, unit: string): Promise<Lauf> {
  const r = await systemctl(k, ["show", `${unit}.service`, "--property=ActiveState,SubState,NRestarts"]);
  if (r.code !== 0) return "fehler";
  const werte = new Map(r.stdout.split("\n").map((z): [string, string] => [z.split("=")[0] ?? "", z.split("=")[1]?.trim() ?? ""]));
  if (werte.get("ActiveState") === "active") return "laeuft";
  const aufgegeben = werte.get("ActiveState") === "failed" && Number(werte.get("NRestarts")) > 0;
  return aufgegeben || werte.get("SubState") === "auto-restart" ? "neustart" : "gestoppt";
}

/** Bricht ab, wenn sich der Zustand nicht lesen lässt oder die App ständig neu startet; sonst, ob sie läuft */
export async function laeuft(k: Kontext, name: string, folge: string): Promise<boolean> {
  const zustand = await lauf(k, einheit(name, "app"));
  if (zustand === "fehler") abbrechen(`${name}: systemctl --user meldet einen Fehler. ${folge}`);
  if (zustand === "neustart") abbrechen(`${name}: Die App stürzt beim Start ab; siehe: ${logs(name)}. ${folge}`);
  return zustand === "laeuft";
}

export const logs = (name: string, dienst = "app") => `journalctl --user -u ${einheit(name, dienst)}`;

/** Wartet, bis die App gesund ist; false, sobald sie abstürzt, oder nach der Wartezeit */
export async function wartenAufApp(k: Kontext, name: string): Promise<boolean> {
  const app = einheit(name, "app");
  const schritte = Math.floor(k.warten / (k.takt > 0 ? k.takt : 1));
  for (const _ of Array.from({ length: schritte + 1 })) {
    // Selbst anstoßen statt auf den nächsten Lauf nach HealthInterval zu warten
    if ((await podman(k, ["healthcheck", "run", app])).code === 0) return true;
    if ((await lauf(k, app)) === "neustart") return false;
    await k.schlafen(k.takt * 1000);
  }
  return false;
}

export function appStatus(k: Kontext, name: string): Promise<Ergebnis> {
  return podman(k, ["exec", einheit(name, "app"), "haben", "status", "--json"]);
}

/** Startet Dienste mit dem Stand ihrer Dateien neu und wartet auf die App */
export async function neuStarten(k: Kontext, name: string, dienste: string[]): Promise<boolean> {
  return (await systemctl(k, ["restart", ...dienste.map((d) => einheit(name, d))])).code === 0 && (await wartenAufApp(k, name));
}

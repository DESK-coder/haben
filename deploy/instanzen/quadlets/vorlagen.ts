/**
 * Die Units einer Instanz aus den Vorlagen in deploy/quadlet/ (dieselben wie für eine einzelne Installation): Namen
 * haben-… werden zu haben-<name>-…, dazu kommen feste Version, eigenes Netz zum Caddy und die Angaben von neu.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { FINTS_PRODUKT_DATEI } from "../neu.ts";
import type { NeuAngaben } from "../pruefen.ts";
import { netzFuer } from "../proxy.ts";
import { einheit, OHNE_FINTS } from "./ablage.ts";

/**
 * Nur Namen am Anfang eines Werts oder Worts: Pfade wie /run/haben-export und Images bleiben, ebenso target= (der Pfad
 * im Container, auf den Variablen wie HABEN_MAIL_SMTP_PASSWORD_FILE zeigen)
 */
export function umbenennen(text: string, name: string, dir: string): string {
  return text
    .replace(/(?<!target=)(?<=^|[=\s`])haben-(?=[a-z])/gm, `haben-${name}-`)
    .replace(/^Description=Haben/m, `Description=Haben ${name}`)
    .replaceAll("haben.network", `haben-${name}.network`)
    .replace(/^NetworkName=haben$/m, `NetworkName=haben-${name}`)
    .replaceAll("%h/.config/haben/", `${dir}/`);
}

/** Ersetzt genau eine erwartete Stelle; fehlt sie, passt die Vorlage nicht mehr zum Werkzeug */
function ersetzen(text: string, suche: RegExp, neu: string): string {
  if (!suche.test(text)) throw new Error(`Die Quadlet-Vorlage hat einen Aufbau, den das Werkzeug nicht kennt (${suche}).`);
  return text.replace(suche, () => neu);
}

const mitVersion = (text: string, version: string) =>
  ersetzen(text, /^(Image=\S+):latest$/m, `${/^(Image=\S+):latest$/m.exec(text)?.[1]}:${version}`)
    // Eine neue Version kommt nur mit update, nach einem Backup
    .replace(/^(?:# `podman auto-update`.*\n)?AutoUpdate=registry\n/m, "");

/**
 * Netze sperrt Podman nicht voneinander ab, solange isolate fehlt; bei Docker ist das die Vorgabe. Mit strict erreicht
 * keine App die einer anderen Instanz, auch nicht über die Adresse (#872).
 */
const ISOLIERT = "Options=isolate=strict";

function appDatei(text: string, a: NeuAngaben, dir: string): string {
  const netz = `Network=haben-${a.name}.network`;
  const volumes = [
    ...(a.ericHome ? [`Volume=${a.ericHome}:${a.ericHome}:ro`] : []),
    ...(a.fintsProduktId === undefined ? ["# Ohne eigene Registrierungsnummer kein FinTS", `Volume=${dir}/${OHNE_FINTS}:${FINTS_PRODUKT_DATEI}:ro,Z`] : []),
  ];
  const zusatz = [
    netz,
    `Network=${netzFuer(a.name)}.network`,
    "# Unter diesem Namen leitet der Caddy weiter",
    `PodmanArgs=--network-alias=haben-${a.name}`,
    "# Wie HEALTHCHECK im Image; Podman liest ihn aus Images im OCI-Format nicht",
    // Als JSON-Liste: In der Schreibweise für die Shell entfernt der Generator das letzte Anführungszeichen
    `HealthCmd=["bun","-e","fetch('http://127.0.0.1:3000/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]`,
    "HealthInterval=30s",
    "HealthTimeout=5s",
    "HealthStartPeriod=60s",
    ...volumes,
  ];
  const mitNetz = ersetzen(text, new RegExp(`^${netz}$`, "m"), zusatz.join("\n"));
  const mitMigration = ersetzen(mitNetz, new RegExp(`^# (?=Secret=${einheit(a.name, "migration-database-url")},)`, "m"), "");
  return a.sso ? ersetzen(mitMigration, new RegExp(`^# (?=Secret=${einheit(a.name, "oidc-client-secret")},)`, "m"), "") : mitMigration;
}

/** OnCalendar des Timers für HH:MM */
export const zeitSetzen = (text: string, zeit: string) => ersetzen(text, /^OnCalendar=.*$/m, `OnCalendar=*-*-* ${zeit}:00`);

export interface Units {
  /** Dateiname und Inhalt für den Quadlet-Generator */
  quadlets: Map<string, string>;
  timer: string;
}

export async function unitsFuer(vorlagen: string, a: NeuAngaben, dir: string, version: string): Promise<Units> {
  const quelle = join(vorlagen, "quadlet");
  const lesen = async (datei: string) => umbenennen(await readFile(join(quelle, datei), "utf8"), a.name, dir);
  const volumes = (await readdir(quelle)).filter((d) => d.endsWith(".volume") && d !== "haben-caddy.volume");
  const quadlets = new Map<string, string>();
  for (const datei of volumes) quadlets.set(datei.replace(/^haben-/, `haben-${a.name}-`), await lesen(datei));
  for (const dienst of ["db", "backup"]) quadlets.set(`${einheit(a.name, dienst)}.container`, mitVersion(await lesen(`haben-${dienst}.container`), version));
  quadlets.set(`${einheit(a.name, "app")}.container`, appDatei(mitVersion(await lesen("haben-app.container"), version), a, dir));
  quadlets.set(`haben-${a.name}.network`, ersetzen(await lesen("haben.network"), /^\[Network\]$/m, `[Network]\n${ISOLIERT}`));
  quadlets.set(`${netzFuer(a.name)}.network`, `# Nur die App von ${a.name} und der Caddy\n[Network]\nNetworkName=${netzFuer(a.name)}\n${ISOLIERT}\n`);
  const timer = await lesen("haben-backup.timer");
  return { quadlets, timer: a.backupZeit === undefined ? timer : zeitSetzen(timer, a.backupZeit) };
}

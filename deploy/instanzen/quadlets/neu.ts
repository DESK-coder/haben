/**
 * neu mit Quadlets: Units, Einstellungen und Podman-Secrets anlegen, dann Caddy, Datenbank, App-Rolle und App starten.
 * Bricht das Anlegen ab, räumt es weg, was es selbst angelegt hat; ab dem ersten Start bleibt alles stehen.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exklusiv } from "../betriebszustand.ts";
import { abbrechen, type Kontext } from "../kontext.ts";
import { APP_ROLLE, base64, CREATEUSER, einrichtungscode, hex, zuFirmen } from "../neu.ts";
import { caddyBlock, domainImCaddy, netzFuer } from "../proxy.ts";
import { type NeuAngaben, pruefeAngaben } from "../pruefen.ts";
import { neuesteVersion } from "../version.ts";
import {
  BACKUP_ENV,
  bilder,
  caddyDatei,
  caddyDerBasis,
  dateiErsetzen,
  einheit,
  ENV,
  OHNE_FINTS,
  quadletDir,
  quadletInstanzen,
  timerDatei,
  timerDir,
} from "./ablage.ts";
import { bilderLaden, namen, podman, pruefePodman, secretAnlegen, systemctl, unitsEinlesen, warnenOhneLinger } from "./podman.ts";
import { proxyEintragen, proxyStarten } from "./proxy.ts";
import { rohSetzen } from "./umgebungsdatei.ts";
import { type Units, umbenennen, unitsFuer } from "./vorlagen.ts";
import { logs, wartenAufApp } from "./zustand.ts";

/** haben.env aus der Vorlage für eine einzelne Installation; Geheimnisse stehen in den Secrets */
export function habenEnv(vorlage: string, a: NeuAngaben): string {
  const b = a.betreiber;
  const werte: [string, string | undefined][] = [
    ["HABEN_INSTANZ", a.name],
    ["DOMAIN", a.domain],
    ["BETTER_AUTH_URL", `https://${a.domain}`],
    ["ELSTER_HERSTELLER_ID", a.herstellerId],
    ["FINTS_PRODUKT_ID", a.fintsProduktId],
    ["HABEN_FIRMENNAME", a.firmenname],
    ["ERIC_HOME", a.ericHome],
    ["HABEN_BETREIBER_NAME", b?.name?.trim()],
    ["HABEN_BETREIBER_SUPPORT_URL", b?.supportUrl],
    ["HABEN_BETREIBER_IMPRESSUM_URL", b?.impressumUrl],
    ["HABEN_BETREIBER_DATENSCHUTZ_URL", b?.datenschutzUrl],
    ["OIDC_ONLY", a.sso && "true"],
    ["OIDC_ISSUER", a.sso?.issuer],
    ["OIDC_CLIENT_ID", a.sso?.clientId],
    ["OIDC_DISPLAY_NAME", a.sso?.anzeigename],
    ["OIDC_GROUPS_CLAIM", a.sso?.gruppenClaim],
    // Eindeutig je Instanz, siehe envFuer in ../neu.ts
    ["OIDC_GROUP_INHABER", a.sso && `haben-${a.name}-inhaber`],
    ["OIDC_GROUP_STEUERBERATUNG", a.sso && `haben-${a.name}-steuerberatung`],
  ];
  return werte.reduce((text, [key, wert]) => (wert === undefined ? text : rohSetzen(text, key, wert)), vorlage);
}

interface Zugang {
  secrets: Map<string, string>;
  /** Passwort der Rolle haben_app */
  appPasswort: string;
}

function zugang(a: NeuAngaben): Zugang {
  const [dbPasswort, appPasswort] = [hex(24), hex(24)];
  const url = (rolle: string, passwort: string) => `postgres://${rolle}:${passwort}@${einheit(a.name, "db")}:5432/haben`;
  const secrets = new Map([
    ["db-password", dbPasswort],
    ["database-url", url(APP_ROLLE, appPasswort)],
    ["migration-database-url", url("haben", dbPasswort)],
    ["auth-secret", base64(32)],
    ["encryption-key", base64(32)],
    ["restic-password", base64(32)],
  ]);
  if (a.sso) secrets.set("oidc-client-secret", a.sso.clientSecret);
  return { secrets, appPasswort };
}

/**
 * Zusätzlich zu pruefeName: Container, Netze und der Name im Netz des Caddy teilen sich hier den Raum haben-<name>-…,
 * die Instanz firma1-app hieße im Netz wie der Container der App von firma1. Ebenso Secrets: haben-firma1-system-smtp
 * gehörte firma1 und firma1-system, haben-firma1-migration-database-url firma1 und firma1-migration
 */
export function pruefeQuadletName(name: string): void {
  if (/(^|-)(app|db|backup|caddy|migration|system)$/.test(name) || name.startsWith("proxy-"))
    abbrechen(`Mit Quadlets darf der Name nicht mit proxy- beginnen und nicht app, db, backup, caddy, migration oder system heißen oder darauf enden: ${name}`);
}

/** Verzeichnis und Domain gehören noch keiner Instanz dieser Basis */
async function pruefeBasis(k: Kontext, a: NeuAngaben): Promise<void> {
  // In Units trennt der Doppelpunkt die Teile von Volume=, % leitet einen Platzhalter von systemd ein
  if (!/^[A-Za-z0-9/._-]+$/.test(k.basis)) abbrechen(`Mit Quadlets darf der Pfad der Basis nur aus Buchstaben, Ziffern, /, ., _ und - bestehen: ${k.basis}`);
  const dir = join(k.basis, a.name);
  if (existsSync(dir)) abbrechen(`${dir} gibt es schon; nichts geändert.`);
  const andere = (await quadletInstanzen(k.basis)).find((i) => i.env.get("DOMAIN") === a.domain);
  if (andere) abbrechen(`Die Domain ${a.domain} gehört schon zur Instanz ${andere.name}.`);
  if (!a.eigenerProxy && (await caddyDerBasis(k)) === null)
    abbrechen(
      `Der gemeinsame Caddy (${caddyDatei(k)}) gehört zu einer anderen Basis; nichts angelegt. Dort anlegen oder mit --eigener-proxy den Block selbst eintragen.`,
    );
  const site = await domainImCaddy(k, a.domain, a.name);
  if (site) abbrechen(`Für ${a.domain} steht schon ein Eintrag im gemeinsamen Caddy (${site}); nichts angelegt.`);
}

/** Nichts überschreiben, vor allem keine Volumes und Schlüssel einer anderen oder gelöschten Instanz */
async function pruefeFrei(k: Kontext, a: NeuAngaben, units: Units, secrets: Iterable<string>): Promise<void> {
  const dateien = [...units.quadlets.keys()].map((d) => join(quadletDir(k), d));
  const datei = [...dateien, timerDatei(k, a.name)].find((d) => existsSync(d));
  if (datei) abbrechen(`${datei} gibt es schon; bitte einen anderen Namen wählen.`);
  const volumes = ["db", "belege", "backups", "eric", "eric-log", "backup-export", "backup-zustand"].map((v) => einheit(a.name, v));
  const gesucht = {
    volume: volumes,
    network: [`haben-${a.name}`, netzFuer(a.name)],
    secret: [...secrets],
    container: ["app", "db", "backup"].map((d) => einheit(a.name, d)),
  } as const;
  for (const [art, liste] of Object.entries(gesucht) as [keyof typeof gesucht, string[]][]) {
    const vorhanden = await namen(k, art);
    const treffer = liste.filter((n) => vorhanden.has(n));
    if (treffer.length > 0) abbrechen(`Podman kennt schon (${art}): ${treffer.join(", ")}; bitte einen anderen Namen wählen. Nichts angelegt.`);
  }
}

async function anlegen(k: Kontext, a: NeuAngaben, dir: string, units: Units, secrets: Map<string, string>): Promise<void> {
  await mkdir(quadletDir(k), { recursive: true });
  await mkdir(timerDir(k), { recursive: true });
  const neu = await mkdtemp(join(k.basis, `.neu-${a.name}-`));
  const angelegt: string[] = [];
  const dateien = new Map([...units.quadlets].map(([datei, text]) => [join(quadletDir(k), datei), text] as const)).set(timerDatei(k, a.name), units.timer);
  const zurueck = async () => {
    for (const datei of dateien.keys()) await rm(datei, { force: true });
    if (angelegt.length > 0) await podman(k, ["secret", "rm", ...angelegt]);
    await rm(neu, { recursive: true, force: true });
  };
  try {
    await writeFile(join(neu, ENV), habenEnv(umbenennen(await readFile(join(k.vorlagen, "haben.env.example"), "utf8"), a.name, dir), a), { mode: 0o600 });
    await writeFile(
      join(neu, BACKUP_ENV),
      `# Ziel und Zugangsdaten des Backups (docs/installation-backup.md); ohne RESTIC_REPOSITORY im Volume ${einheit(a.name, "backups")}\nBACKUP_HOST=haben-${a.name}\n`,
      { mode: 0o600 },
    );
    if (a.fintsProduktId === undefined) await dateiErsetzen(join(neu, OHNE_FINTS), "");
    for (const [name, wert] of secrets) {
      if (!(await secretAnlegen(k, einheit(a.name, name), wert))) abbrechen(`Das Secret ${einheit(a.name, name)} ließ sich nicht anlegen; nichts angelegt.`);
      angelegt.push(einheit(a.name, name));
    }
    for (const [datei, text] of dateien) await dateiErsetzen(datei, text);
    await rename(neu, dir);
  } catch (error) {
    await zurueck();
    throw error;
  }
}

/** Die Schritte von starten() zum Nachholen von Hand; `neu` lässt sich für dieselbe Instanz nicht wiederholen */
function ersterStart(a: NeuAngaben): string[] {
  const app = einheit(a.name, "app");
  return [
    `  podman secret inspect --showsecret ${einheit(a.name, "database-url")}   # Passwort der App-Rolle, zwischen haben_app: und @`,
    // restart: Einen laufenden Caddy brächte start nicht in das neue Netz
    ...(a.eigenerProxy ? [] : ["  systemctl --user restart haben-proxy-caddy   # die anderen Instanzen sind dabei einige Sekunden nicht erreichbar"]),
    `  systemctl --user start ${einheit(a.name, "db")}`,
    `  podman exec -it ${einheit(a.name, "db")} ${CREATEUSER.join(" ")}`,
    `  systemctl --user start ${app}`,
    `  systemctl --user enable --now ${einheit(a.name, "backup")}.timer`,
  ];
}

async function starten(k: Kontext, a: NeuAngaben, appPasswort: string): Promise<void> {
  const db = einheit(a.name, "db");
  const vorDerApp = async () => {
    if (!(await bilderLaden(k, (await bilder(k, a.name)) ?? []))) abbrechen(`Die Images von ${a.name} ließen sich nicht laden; es ist nichts gestartet.`);
    if (!a.eigenerProxy) await proxyStarten(k, a.name);
    // Notify=healthy: start kehrt erst zurück, wenn die Datenbank antwortet
    if ((await systemctl(k, ["start", db])).code !== 0) abbrechen(`Die Datenbank von ${a.name} ließ sich nicht starten; siehe: ${logs(a.name, "db")}`);
    if ((await podman(k, ["exec", "-i", db, ...CREATEUSER], { eingabe: `${appPasswort}\n${appPasswort}\n` })).code !== 0)
      abbrechen(`Die App-Rolle ${APP_ROLLE} von ${a.name} ließ sich nicht anlegen; die App ist nicht gestartet. Siehe: ${logs(a.name, "db")}`);
  };
  await vorDerApp().catch((error: unknown) => {
    if (!(error instanceof Error) || error.name !== "Abbruch") throw error;
    abbrechen([error.message, "Danach von Hand, was noch fehlt:", ...ersterStart(a)].join("\n"));
  });
  if ((await systemctl(k, ["start", einheit(a.name, "app")])).code !== 0) abbrechen(`Die App von ${a.name} ließ sich nicht starten; siehe: ${logs(a.name)}`);
  if ((await systemctl(k, ["enable", "--now", `${einheit(a.name, "backup")}.timer`])).code !== 0)
    abbrechen(`Das tägliche Backup von ${a.name} ließ sich nicht einschalten: systemctl --user enable --now ${einheit(a.name, "backup")}.timer`);
  if (!(await wartenAufApp(k, a.name))) abbrechen(`Die App von ${a.name} ist nicht gesund geworden; siehe: ${logs(a.name)}`);
}

function hinweise(k: Kontext, a: NeuAngaben, dir: string): void {
  k.aus(`Angelegt: ${dir}, Units in ${quadletDir(k)}`);
  k.aus("Diese Schlüssel zusätzlich an einem zweiten Ort sichern (Passwortmanager):");
  for (const secret of ["encryption-key", "auth-secret", "restic-password"]) k.aus(`  podman secret inspect --showsecret ${einheit(a.name, secret)}`);
  if (a.eigenerProxy) {
    k.aus(`Deinen Proxy in das Netz dieser Instanz hängen: in seiner Quadlet-Datei Network=${netzFuer(a.name)}.network ergänzen. Sein Block:`);
    k.aus(caddyBlock(a.domain, a.name).trimEnd());
  }
  if (a.sso) {
    k.aus(`Im Anmeldedienst: Gruppen haben-${a.name}-inhaber und haben-${a.name}-steuerberatung anlegen, Client ${a.sso.clientId} mit`);
    k.aus(`  redirect_uris: [https://${a.domain}/api/auth/callback/oidc]  (Beispiel für Authelia: docs/installation-sso.md)`);
  }
}

export async function neu(k: Kontext, a: NeuAngaben): Promise<void> {
  pruefeAngaben(a);
  pruefeQuadletName(a.name);
  await pruefeBasis(k, a);
  await pruefePodman(k);
  await mkdir(k.basis, { recursive: true });
  // Sonst räumte ein zweites neu für denselben Namen beim Abbruch die Units und Secrets des ersten weg
  await exklusiv(k, a.name, () => anlegenUndStarten(k, a));
}

async function anlegenUndStarten(k: Kontext, a: NeuAngaben): Promise<void> {
  const dir = join(k.basis, a.name);
  const version = a.version ?? (await neuesteVersion(k));
  const { secrets, appPasswort } = zugang(a);
  const units = await unitsFuer(k.vorlagen, a, dir, version);
  await pruefeFrei(
    k,
    a,
    units,
    [...secrets.keys()].map((s) => einheit(a.name, s)),
  );
  await anlegen(k, a, dir, units, secrets);
  if (!a.eigenerProxy) await proxyEintragen(k, a.name, a.domain);
  await unitsEinlesen(k);
  hinweise(k, a, dir);
  await warnenOhneLinger(k);

  const fertig = (code: string | null) => {
    zuFirmen(k);
    k.json?.({ name: a.name, domain: a.domain, verzeichnis: dir, version, gestartet: a.starten, einrichtungscode: code });
  };
  if (!a.starten) {
    k.aus("Nicht gestartet (--nicht-starten). Der erste Start:");
    for (const zeile of ersterStart(a)) k.aus(zeile);
    return fertig(null);
  }
  await starten(k, a, appPasswort);
  if (a.sso) {
    k.aus(`Fertig. Einrichten: https://${a.domain}/setup, angemeldet als Mitglied von haben-${a.name}-inhaber.`);
    return fertig(null);
  }
  const log = await podman(k, ["logs", einheit(a.name, "app")]);
  if (k.json && log.code !== 0) {
    fertig(null);
    abbrechen(`${a.name}: Die App läuft, aber der Einrichtungscode ließ sich nicht abfragen; siehe: ${logs(a.name)}`);
  }
  const code = einrichtungscode(`${log.stdout}\n${log.stderr}`);
  k.aus(code && !k.json ? `Einrichtungscode: ${code}` : `Den Einrichtungscode zeigt: ${logs(a.name)}`);
  k.aus(`Fertig. Einrichten: https://${a.domain}/setup mit dem Einrichtungscode.`);
  fertig(code);
}

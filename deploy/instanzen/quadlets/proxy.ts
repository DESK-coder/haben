/**
 * Der gemeinsame Caddy als Quadlet haben-proxy-caddy: Caddyfile und sites/ liegen wie bei Compose unter <basis>/proxy,
 * die Unit nennt je Instanz deren Netz haben-proxy-<name>. Den laufenden Container hängt das Werkzeug mit podman network
 * connect ein, damit die anderen Instanzen erreichbar bleiben (#1013); beim nächsten Start gilt die Unit.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { abbrechen, type Kontext } from "../kontext.ts";
import { caddyDateien, netzFuer, proxyDir } from "../proxy.ts";
import { pruefeName } from "../pruefen.ts";
import { CADDY_IMAGE } from "../version.ts";
import { caddyDatei, caddyDerBasis, dateiErsetzen, imageAus, quadletDir } from "./ablage.ts";
import { bilderLaden, namen, podman, systemctl, unitsEinlesen } from "./podman.ts";
import { lauf } from "./zustand.ts";

const CADDY = "haben-proxy-caddy";
const LOGS = `journalctl --user -u ${CADDY}`;
export const CADDY_VOLL = `docker.io/library/${CADDY_IMAGE}`;

export function caddyUnit(dir: string, netze: string[], image: string): string {
  return `# Gemeinsamer Caddy für alle Instanzen von Haben, geschrieben von haben-instanzen.ts
[Unit]
Description=Haben – gemeinsamer Caddy (TLS)

[Container]
ContainerName=${CADDY}
Image=${image}
${netze.map((n) => `Network=${n}.network\n`).join("")}PublishPort=80:80
PublishPort=443:443
PublishPort=443:443/udp
Volume=${dir}/Caddyfile:/etc/caddy/Caddyfile:ro,Z
Volume=${dir}/sites:/etc/caddy/sites:ro,Z
Volume=${CADDY}.volume:/data

[Service]
Restart=always

[Install]
WantedBy=default.target
`;
}

/** Netze der Instanzen mit Eintrag in sites/, deren Netz-Unit es gibt */
async function netze(k: Kontext): Promise<string[]> {
  const sites = (await readdir(join(proxyDir(k), "sites"))).filter((d) => d.endsWith(".caddy")).sort();
  return sites.map((d) => netzFuer(d.slice(0, -".caddy".length))).filter((n) => existsSync(join(quadletDir(k), `${n}.network`)));
}

/** Das Image in der Unit des Caddy, undefined ohne gemeinsamen Caddy dieser Basis */
export async function caddyImage(k: Kontext): Promise<string | undefined> {
  return imageAus((await caddyDerBasis(k)) ?? "");
}

/** Tauscht in der vorhandenen Unit nur Image und Netze der Instanzen, der Rest bleibt (etwa ein von Hand geänderter Port) */
function unitAnpassen(text: string, netze: string[], image: string): string {
  const zeilen = text.split("\n").filter((z) => !/^Network=haben-proxy-[a-z0-9-]+\.network$/.test(z));
  return zeilen.flatMap((z) => (z.startsWith("Image=") ? [`Image=${image}`, ...netze.map((n) => `Network=${n}.network`)] : [z])).join("\n");
}

async function unitSchreiben(k: Kontext, image?: string): Promise<string[]> {
  const liste = await netze(k);
  const vorhanden = await caddyDerBasis(k);
  if (vorhanden === null) abbrechen(`${caddyDatei(k)} gehört zu einer anderen Basis; die Unit bleibt, wie sie ist.`);
  const neu = image ?? (await caddyImage(k)) ?? CADDY_VOLL;
  await dateiErsetzen(caddyDatei(k), vorhanden === undefined ? caddyUnit(proxyDir(k), liste, neu) : unitAnpassen(vorhanden, liste, neu));
  return liste;
}

export async function proxyEintragen(k: Kontext, name: string, domain: string): Promise<void> {
  await caddyDateien(k, name, domain);
  await writeFile(join(quadletDir(k), `${CADDY}.volume`), `[Volume]\nVolumeName=${CADDY}\n`);
  await unitSchreiben(k);
}

const neuLesen = (k: Kontext) => podman(k, ["exec", CADDY, "caddy", "reload", "--config", "/etc/caddy/Caddyfile"]);

/** Startet den Caddy oder hängt den laufenden in das Netz der neuen Instanz; die Units sind schon eingelesen */
export async function proxyStarten(k: Kontext, name: string): Promise<void> {
  const netz = netzFuer(name);
  // Ohne andere Instanz hat ein laufender Container kein Netz, in das sich weitere einhängen lassen, und ein Neustart
  // unterbricht niemanden
  if ((await lauf(k, CADDY)) !== "laeuft" || (await netze(k)).length === 1) {
    if (!(await bilderLaden(k, [(await caddyImage(k)) ?? CADDY_VOLL])) || (await systemctl(k, ["restart", CADDY])).code !== 0)
      abbrechen(`Der gemeinsame Caddy ließ sich nicht starten; siehe: ${LOGS}`);
    return;
  }
  if ((await systemctl(k, ["start", `${netz}-network`])).code !== 0 || (await podman(k, ["network", "connect", netz, CADDY])).code !== 0)
    abbrechen(`Der gemeinsame Caddy ließ sich nicht in das Netz ${netz} hängen; siehe: ${LOGS}`);
  if ((await neuLesen(k)).code !== 0) abbrechen(`Der gemeinsame Caddy hat sites/ nicht neu eingelesen und behält die bisherige Konfiguration; siehe: ${LOGS}`);
}

export async function caddyAnheben(k: Kontext): Promise<void> {
  const vorher = await caddyImage(k);
  if (vorher === undefined) abbrechen(`Keinen gemeinsamen Caddy gefunden: ${caddyDatei(k)} fehlt.`);
  if (vorher === CADDY_VOLL) return k.aus(`Der gemeinsame Caddy steht schon auf ${CADDY_IMAGE}.`);
  if (!(await bilderLaden(k, [CADDY_VOLL]))) abbrechen(`${CADDY_IMAGE} ließ sich nicht laden; der gemeinsame Caddy bleibt, wie er ist.`);
  await unitSchreiben(k, CADDY_VOLL);
  await unitsEinlesen(k);
  if ((await lauf(k, CADDY)) === "gestoppt")
    return k.aus(`${CADDY_IMAGE} eingetragen; der gemeinsame Caddy läuft nicht und startet beim nächsten Start damit.`);
  if ((await systemctl(k, ["restart", CADDY])).code !== 0) abbrechen(`Der gemeinsame Caddy ließ sich mit ${CADDY_IMAGE} nicht starten; siehe: ${LOGS}`);
  k.aus(`Der gemeinsame Caddy läuft jetzt mit ${CADDY_IMAGE}.`);
}

/**
 * Nimmt Eintrag und Netz einer gelöschten Instanz weg, ohne den Caddy neu zu starten. Die Unit verliert das Netz, bevor
 * dessen Dienst stoppt: Über Requires= hielte systemd den Caddy sonst mit an.
 */
export async function proxyEntfernen(k: Kontext, name: string): Promise<void> {
  const netz = netzFuer(name);
  const unit = join(quadletDir(k), `${netz}.network`);
  const eintrag = join(proxyDir(k), "sites", `${name}.caddy`);
  const amCaddy = existsSync(eintrag);
  if (!amCaddy && !existsSync(unit) && !(await namen(k, "network")).has(netz))
    abbrechen(`Weder ein Eintrag im gemeinsamen Caddy noch das Netz ${netz}: ${name} ist schon entfernt.`);
  const inhalt = amCaddy ? await readFile(eintrag, "utf8") : "";
  await rm(eintrag, { force: true });
  await rm(unit, { force: true });
  try {
    if (amCaddy) await unitSchreiben(k);
    await unitsEinlesen(k);
    if (amCaddy && (await lauf(k, CADDY)) === "laeuft") {
      if ((await neuLesen(k)).code !== 0) abbrechen(`Der gemeinsame Caddy hat sites/ nicht neu eingelesen; siehe: ${LOGS}. Danach erneut: entfernen ${name}`);
      await podman(k, ["network", "disconnect", netz, CADDY]);
    }
  } catch (error) {
    // Am Eintrag erkennt entfernen beim nächsten Mal, dass der Caddy noch in diesem Netz hängt
    if (amCaddy) await writeFile(eintrag, inhalt);
    throw error;
  }
  await systemctl(k, ["stop", `${netz}-network`]);
  if ((await namen(k, "network")).has(netz) && (await podman(k, ["network", "rm", netz])).code !== 0)
    abbrechen(`Das Netz ${netz} ließ sich nicht entfernen; hängt noch ein eigener Proxy darin? Danach: podman network rm ${netz}`);
  k.aus(`${name}: ${amCaddy ? "Eintrag im gemeinsamen Caddy und " : ""}Netz ${netz} entfernt.`);
}

/** entfernen <name>: holt nach, was loeschen am Caddy nicht geschafft hat */
export async function entfernen(k: Kontext, angaben: string[]): Promise<void> {
  const [name] = angaben;
  if (angaben.length !== 1 || !name) abbrechen("Aufruf: bun deploy/instanzen/haben-instanzen.ts entfernen <name>");
  pruefeName(name);
  if (existsSync(join(k.basis, name)) || (await namen(k, "volume")).has(`haben-${name}-db`))
    abbrechen(
      `Die Instanz ${name} oder ihre Daten gibt es noch; nichts geändert. Erst: sperren, export und loeschen ${name} --ja (docs/installation-instanzen.md).`,
    );
  await proxyEntfernen(k, name);
}

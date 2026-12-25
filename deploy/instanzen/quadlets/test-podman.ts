/**
 * Nachgebautes podman und systemctl für die Tests: merkt sich Secrets, Volumes, Netze und laufende Dienste. Jeder Aufruf
 * steht in `aufrufe`. Mit echtem Podman 5 und systemd laufen diese Tests nicht (docs/entwicklung.md, Tests).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ausfuehren, bunAusfuehren, type Ergebnis } from "../ausfuehren.ts";
import { type Abhaengigkeiten, main } from "../haben-instanzen.ts";
import { VORLAGEN } from "../test-docker.ts";

const ok = (stdout = ""): Ergebnis => ({ code: 0, stdout, stderr: "" });
/** Schreibt, was haben export schriebe: ein Jahresarchiv und die Prüfsummen */
function archivSchreiben(quelle: string, ziel: string): Ergebnis {
  const dateien = ["LIESMICH.txt", "protokoll/audit.csv", "protokoll/pruefwert.txt", "pruefsummen.sha256", "index.xml"];
  mkdirSync(join(quelle, "protokoll"), { recursive: true });
  for (const datei of dateien) writeFileSync(join(quelle, datei), datei);
  const name = "Haben-2026-2026-12-01.zip";
  execFileSync("zip", ["-q", join(ziel, name), ...dateien], { cwd: quelle });
  const summe = createHash("sha256")
    .update(readFileSync(join(ziel, name)))
    .digest("hex");
  writeFileSync(join(ziel, "PRUEFSUMMEN.txt"), `${summe}  ${name}\n`);
  return ok();
}

const fehler = (stderr = "Error"): Ergebnis => ({ code: 1, stdout: "", stderr });

const zustand = () => ({
  podman: "5.4.2",
  secrets: new Map<string, string>(),
  volumes: new Set<string>(),
  netze: new Set<string>(),
  caddyNetze: new Set<string>(),
  dienste: new Set<string>(),
  /** Antwort von systemctl show je Unit statt active oder inactive */
  zustand: new Map<string, string>(),
  /** Version der App im laufenden Container je Instanz; gesetzt beim Start aus der Unit */
  versionen: new Map<string, string>(),
  /** Stand von HABEN_READONLY je Instanz beim letzten Start der App; eine geänderte haben.env wirkt erst nach dem Neustart */
  gesperrt: new Map<string, boolean>(),
  /** Volume der Belege im Container der App statt des eigenen */
  belege: undefined as string | undefined,
  /** Befehle, die scheitern: Anfang der Zeile */
  kaputt: new Set<string>(),
  aenderung: false,
});

/** Antwort von systemctl show auf ActiveState und Co. */
function zeigen(z: ReturnType<typeof zustand>, ziele: string[]): Ergebnis {
  if (ziele.length === 0) return ok("Version=257\n");
  const sonst = (n: string) => `ActiveState=${z.dienste.has(n) ? "active" : "inactive"}\nSubState=x\nNeedDaemonReload=${z.aenderung ? "yes" : "no"}`;
  return ok(ziele.map((n) => z.zustand.get(n) ?? sonst(n)).join("\n\n"));
}

function nachbau(dir: string, basis: string, units: string) {
  const z = zustand();
  const aufrufe: string[] = [];
  const eingaben = new Map<string, string>();
  /** Image= der App in dem Moment, in dem das Backup lief */
  const beimBackup: string[] = [];

  const unit = (name: string) => readFileSync(join(units, `${name}.container`), "utf8");
  const image = (name: string) => /^Image=(\S+)$/m.exec(unit(name))?.[1] ?? "";
  const umgebungVon = (name: string) => readFileSync(join(basis, name, "haben.env"), "utf8");

  function starten(name: string): void {
    z.dienste.add(name);
    const text = existsSync(join(units, `${name}.container`)) ? unit(name) : "";
    for (const m of text.matchAll(/^Volume=([\w-]+?)(?:\.volume)?:/gm)) z.volumes.add(m[1] ?? "");
    const netze = [...text.matchAll(/^Network=(\S+)\.network$/gm)].map((m) => m[1] ?? "");
    for (const n of netze) z.netze.add(n);
    if (name === "haben-proxy-caddy") z.caddyNetze = new Set(netze);
    const app = /^haben-(.+)-app$/.exec(name)?.[1];
    if (app) {
      z.versionen.set(app, image(name).split(":").at(-1) ?? "");
      const env = /^EnvironmentFile=(\S+)$/m.exec(text)?.[1] ?? "";
      z.gesperrt.set(app, /^HABEN_READONLY=true$/m.test(readFileSync(env, "utf8")));
    }
    if (name.endsWith("-backup")) beimBackup.push(image(name.replace(/backup$/, "app")));
  }

  function systemctl([befehl = "", ...rest]: string[]): Ergebnis {
    const ziele = rest.filter((a) => !a.startsWith("--")).map((a) => a.replace(/\.service$/, ""));
    if (befehl === "show") return zeigen(z, ziele);
    if (befehl === "start" || befehl === "restart")
      for (const n of ziele) {
        if (n.endsWith("-network")) z.netze.add(n.replace(/-network$/, ""));
        else starten(n);
      }
    if (befehl === "stop") for (const n of ziele) z.dienste.delete(n);
    return ok();
  }

  function haben(name: string, args: string[]): Ergebnis {
    if (args[0] === "printenv") return ok(`${args[1] === "DATABASE_URL" ? z.secrets.get(`haben-${name}-database-url`) : ""}\n`);
    return ok(JSON.stringify({ version: z.versionen.get(name), readonly: z.gesperrt.get(name), summary: {} }));
  }

  function podmanExec(args: string[], eingabe?: string): Ergebnis {
    const [container = "", ...befehl] = args.filter((a) => a !== "-i");
    if (eingabe !== undefined) eingaben.set(container, eingabe);
    const app = /^haben-(.+)-app$/.exec(container)?.[1];
    return app ? haben(app, befehl) : ok();
  }

  function podman(args: string[], env: Record<string, string>, eingabe?: string): Ergebnis {
    const [a = "", b = "", ...rest] = args;
    const mengen: Record<string, Set<string>> = { volume: z.volumes, network: z.netze };
    if (a === "version") return ok(`${z.podman}\n`);
    if (a === "ps") return ok([...z.dienste].join("\n"));
    if (a === "secret" && b === "create") return z.secrets.set(rest[1] ?? "", env[rest[2] ?? ""] ?? "") && ok();
    if (a === "secret" && b === "rm") return rest.forEach((s) => void z.secrets.delete(s)) ?? ok();
    if (b === "ls") return ok([...(a === "secret" ? z.secrets.keys() : (mengen[a] ?? []))].join("\n"));
    // Ohne -f lehnt Podman ein Netz ab, in dem noch ein Container hängt
    if (a === "network" && b === "rm" && rest.some((n) => z.caddyNetze.has(n))) return fehler();
    if (b === "rm") return rest.every((n) => mengen[a]?.delete(n)) ? ok() : fehler();
    if (b === "connect") return z.caddyNetze.add(rest[0] ?? "") && ok();
    if (b === "disconnect") return z.caddyNetze.delete(rest[0] ?? "") ? ok() : fehler();
    if (a === "container")
      return rest[1]?.includes("Mounts")
        ? ok(
            rest
              .slice(2)
              .map((n) => `id-${n} ${z.belege ?? n.replace(/app$/, "belege")}:/var/lib/haben/belege ${n}:/var/lib/postgresql/data`)
              .join("\n"),
          )
        : ok(`sha-${z.versionen.get(/^haben-(.+)-app$/.exec(rest.at(-1) ?? "")?.[1] ?? "")}\n`);
    if (a === "image" && b === "inspect") return ok(`sha-${args.at(-1)?.split(":").at(-1)}\n`);
    if (a === "exec") return podmanExec(args.slice(1), eingabe);
    if (a === "run") return archivSchreiben(join(dir, "quelle"), args.find((x) => x.endsWith(":/export:Z"))?.split(":")[0] ?? "");
    if (a === "logs") return { code: 0, stdout: "", stderr: "Haben ist noch nicht eingerichtet. Einrichtungscode für https://x/setup: abcd-efgh\n" };
    return ok();
  }

  const ausfuehren: Ausfuehren = async ([programm = "", ...args], optionen) => {
    const aufruf = [programm, ...args].join(" ");
    aufrufe.push(aufruf);
    if ([...z.kaputt].some((k) => aufruf.startsWith(k))) return fehler();
    if (programm === "systemctl") return systemctl(args.slice(1));
    if (programm === "podman") return podman(args, optionen.env, optionen.eingabe);
    if (programm === "unzip") return bunAusfuehren([programm, ...args], optionen);
    if (programm === "loginctl") return ok("yes\n");
    return { code: 127, stdout: "", stderr: `${programm}: not found` };
  };

  return { z, aufrufe, eingaben, beimBackup, unit, env: umgebungVon, ausfuehren };
}

export function umgebung() {
  const dir = mkdtempSync(join(tmpdir(), "haben-quadlets-"));
  const basis = join(dir, "haben");
  const units = join(dir, ".config", "containers", "systemd");
  const { ausfuehren, ...n } = nachbau(dir, basis, units);

  async function lauf(...args: string[]) {
    const [stdout, stderr]: [string[], string[]] = [[], []];
    const a: Abhaengigkeiten = {
      vorlagen: VORLAGEN,
      ausfuehren,
      shell: { PATH: "/usr/bin:/bin", HOME: dir },
      abrufen: async () => 200,
      abrufenJson: async () => ({ tag_name: "v10.0.0" }),
      schlafen: async () => {},
      warten: 3,
      takt: 0,
      aus: (zeile) => stdout.push(zeile),
      fehler: (zeile) => stderr.push(zeile),
      eingabe: () => "clientsecret-geheim\n",
    };
    const status = await main(["--basis", basis, ...args], a);
    return { status, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }
  return {
    dir,
    basis,
    units,
    ...n,
    lauf,
    dateien: () => (existsSync(units) ? readdirSync(units).sort() : []),
    schreiben: (pfad: string, text: string) => {
      mkdirSync(join(pfad, ".."), { recursive: true });
      writeFileSync(pfad, text);
    },
    aufraeumen: () => rmSync(dir, { recursive: true, force: true }),
  };
}

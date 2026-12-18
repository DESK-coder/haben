import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { BriefpapierPruefung } from "@haben/dokumente";

export const BRIEFPAPIER_PDF_TIMEOUT_MS = 15_000;
export const BRIEFPAPIER_PDF_MAX_MEMORY_BYTES = 512 * 1024 * 1024;
const MAX_WARTENDE_PRUEFUNGEN = 4;
const workerQuelle = fileURLToPath(new URL("./briefpapier-pdf-worker.ts", import.meta.url));
const warteschlange: { aktuell: Promise<void> } = { aktuell: Promise.resolve() };
const wartende = { anzahl: 0 };

async function speicher(pid: number | undefined): Promise<number | null> {
  if (pid === undefined) return null;
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    const kib = /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1];
    return kib ? Number(kib) * 1024 : null;
  } catch {
    return new Promise((resolve) => {
      execFile("ps", ["-o", "rss=", "-p", String(pid)], (error, stdout) => resolve(error || !/^\s*\d+\s*$/.test(stdout) ? null : Number(stdout) * 1024));
    });
  }
}

function befehl(): { command: string[]; worker: string } {
  const worker = process.env.BRIEFPAPIER_PDF_WORKER_PATH ?? workerQuelle;
  return { command: [process.execPath, "--no-env-file"], worker };
}

function starte(bytes: Uint8Array): Promise<BriefpapierPruefung> {
  return new Promise((resolve) => {
    const { command, worker } = befehl();
    const zustand = { settled: false, responded: false };
    const child: ChildProcess = spawn("/bin/sh", ["-c", 'ulimit -c 0 && exec "$@"', "sh", ...command, worker], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "json",
      env: { PATH: process.env.PATH ?? "" },
      cwd: "/",
    });
    const finish = (result: BriefpapierPruefung, kill = false) => {
      if (zustand.settled) return;
      zustand.settled = true;
      clearTimeout(timeout);
      clearInterval(memory);
      if (kill) child.kill("SIGKILL");
      resolve(result);
    };
    const timeout = setTimeout(() => finish({ geeignet: false, gruende: ["Die PDF-Prüfung überschritt ihr Zeitlimit."] }, true), BRIEFPAPIER_PDF_TIMEOUT_MS);
    const memory = setInterval(() => {
      void speicher(child.pid).then((bytesUsed) => {
        if (zustand.settled) return;
        if (bytesUsed === null) {
          finish({ geeignet: false, gruende: ["Der Speicherverbrauch der PDF-Prüfung ließ sich nicht begrenzen."] }, true);
        } else if (bytesUsed >= BRIEFPAPIER_PDF_MAX_MEMORY_BYTES) {
          finish({ geeignet: false, gruende: ["Die PDF-Prüfung überschritt ihr Speicherlimit."] }, true);
        }
      });
    }, 25);
    child.on("message", (message: BriefpapierPruefung) => {
      zustand.responded = true;
      finish(message);
    });
    child.on("error", () => finish({ geeignet: false, gruende: ["Der PDF-Prüfprozess konnte nicht gestartet werden."] }));
    child.on("close", () => {
      if (!zustand.responded) finish({ geeignet: false, gruende: ["Der PDF-Prüfprozess wurde unerwartet beendet."] });
    });
    child.send({ bytes: Buffer.from(bytes).toString("base64") }, (error) => {
      if (error) finish({ geeignet: false, gruende: ["Die PDF-Prüfung konnte nicht gestartet werden."] }, true);
    });
  });
}

/** Führt PDF-lib-Prüfungen einzeln in einem kurzlebigen, speicher- und zeitbegrenzten Prozess aus. */
export function pruefeBriefpapierPdfBegrenzt(bytes: Uint8Array): Promise<BriefpapierPruefung> {
  if (wartende.anzahl >= MAX_WARTENDE_PRUEFUNGEN + 1)
    return Promise.resolve({ geeignet: false, gruende: ["Der PDF-Prüfer ist gerade ausgelastet. Bitte später erneut versuchen."] });
  wartende.anzahl++;
  const ergebnis = warteschlange.aktuell.then(() => starte(bytes)).catch(() => ({ geeignet: false, gruende: ["Der PDF-Prüfprozess ist fehlgeschlagen."] }));
  warteschlange.aktuell = ergebnis.then(
    () => undefined,
    () => undefined,
  );
  return ergebnis.finally(() => wartende.anzahl--);
}

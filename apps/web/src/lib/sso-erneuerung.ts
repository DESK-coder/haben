import { isRolle, type Rolle } from "./rollen.ts";
import { SSO_ERNEUERN_PATH, SsoErneuerungAusnahme, istSsoVorab } from "./sso-vorab.ts";

export type SsoErneuerungFehler = "abgebrochen" | "anbieter" | "fehler" | "gedrosselt" | "gruppe" | "konto" | "nicht-angenommen" | "popup-blockiert" | "rolle";

export type SsoErneuerungResult = { ok: true } | { ok: false; grund: SsoErneuerungFehler };

export type SsoErneuerungStand = { art: "ruhig" } | { art: "laeuft" } | { art: "fehler"; grund: SsoErneuerungFehler } | { art: "manuell-erneuert" };

interface SsoKonto {
  id: string;
  role: Rolle;
  ssoExpiresAt: number | null;
}

interface ErgebnisNachricht {
  v: string;
  art: "fertig" | "fehler";
  grund?: string;
}

interface Versuch {
  id: string;
  erwartet: SsoKonto;
  popup: Window | null;
  channel: BroadcastChannel | null;
  pruefung: Promise<SsoErneuerungResult> | null;
  beendet: boolean;
  promise: Promise<SsoErneuerungResult>;
  resolve: (result: SsoErneuerungResult) => void;
  storage: (event: StorageEvent) => void;
}

const RUHIG: SsoErneuerungStand = { art: "ruhig" };
const POPUP_VERMERK = "haben.sso-erneuern.popup";
const listeners = new Set<() => void>();
let stand: SsoErneuerungStand = RUHIG;
let konto: SsoKonto | null = null;
let laufend: Promise<SsoErneuerungResult> | undefined;
let aktiv: Versuch | null = null;
let sperre: SsoErneuerungFehler | null = null;

export function ssoErneuerungText(grund: SsoErneuerungFehler): string {
  switch (grund) {
    case "abgebrochen":
      return "Die Anmeldung wurde abgebrochen.";
    case "anbieter":
      return "Der Anmeldedienst ist vorübergehend nicht erreichbar.";
    case "gedrosselt":
      return "Zu viele Anmeldeversuche. Bitte einen Moment warten.";
    case "gruppe":
      return "Der Anmeldedienst hat keinen Haben-Zugang mehr bestätigt.";
    case "konto":
      return "Die erneute Anmeldung gehört zu einem anderen Haben-Konto.";
    case "rolle":
      return "Die Rolle dieses Haben-Kontos hat sich geändert.";
    case "popup-blockiert":
      return "Das Anmeldefenster wurde vom Browser blockiert.";
    case "nicht-angenommen":
      return "Die erneuerte Anmeldung wurde noch nicht angenommen.";
    default:
      return "Die erneute Anmeldung ist fehlgeschlagen.";
  }
}

function setStand(next: SsoErneuerungStand) {
  stand = next;
  for (const listener of listeners) listener();
}

export const ssoErneuerungStand = (): SsoErneuerungStand => stand;
export const ssoErneuerungStandServer = (): SsoErneuerungStand => RUHIG;

export function subscribeSsoErneuerung(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function merkeSsoKonto(value: SsoKonto): void {
  konto = value;
}

export function schliesseSsoErneuerungHinweis(): void {
  if (stand.art === "fehler" || stand.art === "manuell-erneuert") setStand(RUHIG);
}

const kanalName = (id: string) => `haben-sso-erneuern:${id}`;
const speicherName = (id: string) => `haben.sso-erneuern.${id}`;

/** Das Popup merkt den Vorgang fürs gleichnamige Haben-Fenster; Formulardaten verlassen die Hauptseite nie. */
export function merkeSsoPopup(id: string): void {
  try {
    window.sessionStorage.setItem(POPUP_VERMERK, id);
  } catch {
    // Die Erfolgsseite kennt die ID weiter über die Adresse; nur Fehler können dann nicht gemeldet werden.
  }
}

export function ssoPopupVermerk(): string | null {
  try {
    return window.sessionStorage.getItem(POPUP_VERMERK);
  } catch {
    return null;
  }
}

export function vergissSsoPopup(): void {
  try {
    window.sessionStorage.removeItem(POPUP_VERMERK);
  } catch {
    // Kein dauerhafter Zustand nötig.
  }
}

/** Erfolg ist nur ein Hinweis: Das öffnende Fenster prüft die Sitzung anschließend selbst beim Server. */
export function meldeSsoErneuerung(id: string, art: "fertig" | "fehler", grund?: string): void {
  const message: ErgebnisNachricht = { v: id, art, ...(grund ? { grund } : {}) };
  try {
    const channel = new BroadcastChannel(kanalName(id));
    channel.postMessage(message);
    channel.close();
  } catch {
    // Der Storage-Event ist die zweite, unabhängige Zustellung.
  }
  try {
    window.localStorage.setItem(speicherName(id), JSON.stringify(message));
  } catch {
    // BroadcastChannel bleibt der primäre Weg.
  }
}

function nachricht(value: unknown, id: string): ErgebnisNachricht | null {
  if (!objekt(value)) return null;
  if (value.v !== id || (value.art !== "fertig" && value.art !== "fehler")) return null;
  return { v: id, art: value.art, ...(typeof value.grund === "string" ? { grund: value.grund } : {}) };
}

function fehlerGrund(reason: string | undefined): SsoErneuerungFehler {
  if (reason === "429") return "gedrosselt";
  if (reason === "anbieter") return "anbieter";
  if (reason === "gruppe" || reason === "gruppen-doppelt") return "gruppe";
  return "fehler";
}

function objekt(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function erneuteSitzung(erwartet: SsoKonto): Promise<SsoErneuerungResult> {
  try {
    // Erst nach dem Popup-Callback: Eine Vorab-Abfrage könnte die abgelaufene Sitzung zusätzlich löschen.
    const response = await fetch("/api/auth/get-session", { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return { ok: false, grund: response.status >= 500 ? "anbieter" : "nicht-angenommen" };
    const state: unknown = await response.json();
    if (!objekt(state) || !objekt(state.user) || !objekt(state.session)) return { ok: false, grund: "nicht-angenommen" };
    const { id } = state.user;
    const role = state.session.ssoRole;
    const expires = state.session.ssoExpiresAt;
    if (typeof id !== "string" || !isRolle(role)) return { ok: false, grund: "nicht-angenommen" };
    if (typeof expires !== "string" && typeof expires !== "number") return { ok: false, grund: "nicht-angenommen" };
    const expiresAt = new Date(expires).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return { ok: false, grund: "nicht-angenommen" };
    if (id !== erwartet.id) return { ok: false, grund: "konto" };
    if (role !== erwartet.role) return { ok: false, grund: "rolle" };
    konto = { id, role, ssoExpiresAt: expiresAt };
    return { ok: true };
  } catch {
    return { ok: false, grund: "anbieter" };
  }
}

function beende(versuch: Versuch, result: SsoErneuerungResult): void {
  if (versuch.beendet) return;
  versuch.beendet = true;
  versuch.channel?.close();
  window.removeEventListener("storage", versuch.storage);
  try {
    window.localStorage.removeItem(speicherName(versuch.id));
  } catch {
    // Kein dauerhafter Zustand nötig.
  }
  try {
    versuch.popup?.close();
  } catch {
    // COOP kann die Referenz trennen; die Abschlussseite schließt sich selbst.
  }
  if (aktiv === versuch) aktiv = null;
  sperre = result.ok ? null : result.grund;
  setStand(result.ok ? RUHIG : { art: "fehler", grund: result.grund });
  versuch.resolve(result);
}

function oeffnePopup(versuch: Versuch): void {
  if (versuch.beendet) return;
  const ziel = `${SSO_ERNEUERN_PATH}?anmelden=sso&v=${encodeURIComponent(versuch.id)}`;
  try {
    versuch.popup = window.open(ziel, `haben-sso-${versuch.id}`, "popup,width=560,height=760");
  } catch {
    versuch.popup = null;
  }
  if (!versuch.popup) beende(versuch, { ok: false, grund: "popup-blockiert" });
}

function startePopup(erwartet: SsoKonto): Promise<SsoErneuerungResult> {
  const id = crypto.randomUUID();
  let resolve!: (result: SsoErneuerungResult) => void;
  // Das aktuelle ES-Ziel enthält Promise.withResolvers noch nicht.
  const promise = new Promise<SsoErneuerungResult>((resolvePromise) => {
    resolve = resolvePromise;
  });
  const versuch: Versuch = {
    id,
    erwartet,
    popup: null,
    channel: null,
    pruefung: null,
    beendet: false,
    promise,
    resolve,
    storage: () => {},
  };
  const fertig = () => {
    if (versuch.beendet) return;
    versuch.pruefung ??= erneuteSitzung(versuch.erwartet).then((result) => {
      beende(versuch, result);
      return result;
    });
  };
  const fehler = (reason?: string) => beende(versuch, { ok: false, grund: fehlerGrund(reason) });
  try {
    versuch.channel = new BroadcastChannel(kanalName(id));
    versuch.channel.onmessage = (event) => {
      const message = nachricht(event.data, id);
      if (message?.art === "fertig") fertig();
      if (message?.art === "fehler") fehler(message.grund);
    };
  } catch {
    versuch.channel = null;
  }
  versuch.storage = (event) => {
    if (event.key !== speicherName(id) || !event.newValue) return;
    try {
      const message = nachricht(JSON.parse(event.newValue), id);
      if (message?.art === "fertig") fertig();
      if (message?.art === "fehler") fehler(message.grund);
    } catch {
      // Fremde oder beschädigte Storage-Werte sind kein Anmeldenachweis.
    }
  };
  window.addEventListener("storage", versuch.storage);
  aktiv = versuch;
  setStand({ art: "laeuft" });
  oeffnePopup(versuch);
  return promise;
}

function erneuern(): Promise<SsoErneuerungResult> {
  const erwartet = konto;
  if (typeof window === "undefined" || !erwartet?.ssoExpiresAt) return Promise.resolve({ ok: false, grund: "fehler" });
  return startePopup(erwartet);
}

/** Höchstens ein automatischer Durchlauf je Tab; parallele abgelehnte Schreibzugriffe warten auf denselben. */
function einzelneErneuerung(): Promise<SsoErneuerungResult> {
  laufend ??= erneuern().finally(() => {
    laufend = undefined;
  });
  return laufend;
}

export async function erneuereSso(): Promise<SsoErneuerungResult> {
  if (sperre) {
    setStand({ art: "fehler", grund: sperre });
    return { ok: false, grund: sperre };
  }
  const result = await einzelneErneuerung();
  sperre = result.ok ? null : result.grund;
  if (!result.ok && stand.art !== "fehler") setStand({ art: "fehler", grund: result.grund });
  return result;
}

export async function erneuereSsoVonHand(): Promise<void> {
  sperre = null;
  const result = await einzelneErneuerung();
  sperre = result.ok ? null : result.grund;
  setStand(result.ok ? { art: "manuell-erneuert" } : { art: "fehler", grund: result.grund });
}

export function oeffneSsoPopupErneut(): void {
  if (aktiv && !aktiv.beendet) oeffnePopup(aktiv);
}

export function brichSsoErneuerungAb(): void {
  if (aktiv && !aktiv.beendet) beende(aktiv, { ok: false, grund: "abgebrochen" });
}

export function vergissSsoKonto(): void {
  brichSsoErneuerungAb();
  konto = null;
  sperre = null;
  setStand(RUHIG);
}

export const UNKLARES_ERGEBNIS =
  "Der Vorgang konnte nicht bestätigt werden. Prüfe, ob er bereits ausgeführt wurde, bevor du ihn erneut ausführst. Deine Eingaben bleiben erhalten.";

function abbrechen(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // Der bereits verworfene Antwortkörper braucht keine weitere Behandlung.
  }
}

function erneuerungsfehler(result: { ok: false; grund: SsoErneuerungFehler }): SsoErneuerungAusnahme {
  return new SsoErneuerungAusnahme(`${ssoErneuerungText(result.grund)} Der Vorgang wurde nicht ausgeführt. Deine Eingaben bleiben erhalten.`);
}

function sperrfehler(grund: SsoErneuerungFehler): SsoErneuerungAusnahme {
  sperre = grund;
  setStand({ art: "fehler", grund });
  return erneuerungsfehler({ ok: false, grund });
}

function unklaresErgebnis(response?: Response): Error {
  if (response) abbrechen(response);
  return new Error(UNKLARES_ERGEBNIS);
}

function schreibendSso(init: RequestInit | undefined): boolean {
  return (init?.method?.toUpperCase() === "POST" || init?.method?.toUpperCase() === "PUT") && konto?.ssoExpiresAt != null;
}

/**
 * Einziger automatischer Wiederholungspunkt. Der Body ist hier bereits ein String, FormData oder Uploadteil und kann unverändert
 * erneut gesendet werden. Ein allgemeiner Status 401 ist dagegen kein Beweis, dass der Fach-Handler nicht lief.
 */
export function createSsoFetch(base: typeof fetch, renew: () => Promise<SsoErneuerungResult> = erneuereSso): typeof fetch {
  return async (input, init) => {
    if (!schreibendSso(init) || init?.signal?.aborted) return base(input, init);
    if (sperre) throw sperrfehler(sperre);
    let erneuert = false;
    if (konto!.ssoExpiresAt! <= Date.now()) {
      const result = await renew();
      if (!result.ok) throw erneuerungsfehler(result);
      erneuert = true;
    }

    const senden = async (): Promise<Response> => {
      try {
        return await base(input, init);
      } catch (error) {
        if (init?.signal?.aborted) throw error;
        throw unklaresErgebnis();
      }
    };

    let response = await senden();
    if (istSsoVorab(response)) {
      abbrechen(response);
      if (erneuert) throw sperrfehler("nicht-angenommen");
      const result = await renew();
      if (!result.ok) throw erneuerungsfehler(result);
      erneuert = true;
      response = await senden();
      if (istSsoVorab(response)) {
        abbrechen(response);
        throw sperrfehler("nicht-angenommen");
      }
    }
    if (response.status === 401 || response.status >= 500) throw unklaresErgebnis(response);
    return response;
  };
}

export const ssoFetch = createSsoFetch(globalThis.fetch);

import { createVerify, generateKeyPairSync, type KeyObject, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { currentDay } from "./daten.ts";

/**
 * Nachgebaute API von Enable Banking für enablebanking-abruf.spec.ts und eb-kontenwahl.spec.ts: Bankenliste, Freigabe auf einer
 * Seite der Bank mit Rückleitung zu Haben, Sitzung, Umsätze über mehrere Seiten und Kontostand. Jede Anfrage braucht wie beim
 * Original ein mit dem Schlüssel der Anwendung signiertes JWT; das Schlüsselpaar entsteht bei jedem Lauf neu. Aufbau der
 * Antworten: packages/import/src/enablebanking/client.ts und https://enablebanking.com/docs/api/reference/.
 */

/** `ref` ist die `entry_reference`; ohne sie erkennt Haben den Umsatz am Inhalt. `vorgemerkt`: noch nicht gebucht (PDNG) */
export type EbUmsatz = { tag: string; betrag: string; name: string; zweck: string; ref?: string; vorgemerkt?: boolean };
/** Ohne `iban` etwa eine Kreditkarte; `produkt`, `bezeichnung` und `inhaber` sind `product`, `details` und `name` der API */
export type EbKonto = { key: string; iban?: string; produkt?: string; bezeichnung?: string; inhaber?: string; umsaetze: EbUmsatz[] };
/** `tage`: so lange gilt eine Freigabe höchstens */
export type EbBank = { name: string; tage: number; konten: EbKonto[] };

type Freigabe = { bank: EbBank; bis: string; state: string };
type Sitzung = { bank: EbBank; bis: string; konten: Map<string, EbKonto>; widerrufen: boolean };
type Antwort = { status: number; inhalt?: object; html?: string; ziel?: string };
/** `anfrage` steht danach in `anfragen` */
type Beantwortet = { anfrage: string; antwort: Antwort };

const UMSAETZE_JE_SEITE = 2;
const TAG = 86_400;

const pem = (schluessel: KeyObject) => schluessel.export({ type: "pkcs8", format: "pem" }).toString();
const schluesselpaar = () => generateKeyPairSync("rsa", { modulusLength: 2048 });

/**
 * Welchen Status und Text Enable Banking zu einem Fehler nennt, ist nicht am Original geprüft. Haben liest `message` und hält bei
 * den Umsätzen 401 und 403 für eine abgelaufene oder widerrufene Zustimmung (bank-sync.ts)
 */
const fehler = (status: number, message: string): Antwort => ({ status, inhalt: { code: status, message } });

/** Prüft Verfahren, Unterschrift, Anwendung und Laufzeit. Höchstens 24 Stunden sind eine Annahme; Haben nimmt eine Stunde */
function angemeldet(anmeldung: string, anwendung: string, schluessel: KeyObject): boolean {
  const [kopf = "", inhalt = "", unterschrift = ""] = anmeldung.replace(/^Bearer /, "").split(".");
  if (!createVerify("RSA-SHA256").update(`${kopf}.${inhalt}`).verify(schluessel, Buffer.from(unterschrift, "base64url"))) return false;
  const lies = (teil: string) => JSON.parse(Buffer.from(teil, "base64url").toString()) as Record<string, unknown>;
  const [{ alg, kid }, { iss, aud, iat, exp }] = [lies(kopf), lies(inhalt)];
  const jetzt = Date.now() / 1000;
  const laeuft = Number(iat) <= jetzt && jetzt < Number(exp) && Number(exp) - Number(iat) <= TAG;
  return laeuft && alg === "RS256" && kid === anwendung && iss === "enablebanking.com" && aud === "api.enablebanking.com";
}

async function rumpf(request: IncomingMessage): Promise<Record<string, unknown>> {
  const teile: Buffer[] = [];
  for await (const teil of request) teile.push(teil as Buffer);
  return teile.length > 0 ? JSON.parse(Buffer.concat(teile).toString("utf8")) : {};
}

function umsatzAntwort({ tag, betrag, name, zweck, ref, vorgemerkt }: EbUmsatz) {
  const eingang = !betrag.startsWith("-");
  return {
    entry_reference: ref ?? null,
    // Kann sich ändern und ist kein Ersatz für entry_reference (packages/import/src/enablebanking/batch.ts); hier bei jedem Abruf neu
    transaction_id: randomUUID(),
    transaction_amount: { currency: "EUR", amount: betrag.replace("-", "") },
    credit_debit_indicator: eingang ? "CRDT" : "DBIT",
    status: vorgemerkt ? "PDNG" : "BOOK",
    booking_date: vorgemerkt ? null : tag,
    value_date: tag,
    [eingang ? "debtor" : "creditor"]: { name },
    remittance_information: [zweck],
  };
}

/** Gebuchter Tagesendsaldo und davor ein höherer verfügbarer, den Haben nicht nehmen darf */
function saldenAntwort({ umsaetze }: EbKonto) {
  const cent = umsaetze.filter((u) => !u.vorgemerkt).reduce((summe, u) => summe + Math.round(Number(u.betrag) * 100), 100_000);
  const saldo = (balance_type: string, betrag: number) => ({
    name: balance_type,
    balance_type,
    balance_amount: { currency: "EUR", amount: (betrag / 100).toFixed(2) },
    reference_date: currentDay(),
  });
  return { balances: [saldo("ITAV", cent + 500_000), saldo("CLBD", cent)] };
}

type Einstellung = { port: number; rueckleitung: string; banken: EbBank[] };

/** Freigabe bei der Bank: Haben startet sie, der Browser öffnet die Seite der Bank, und Haben löst den Code der Rückleitung ein */
function freigabeBeiDerBank({ port, rueckleitung, banken }: Einstellung) {
  const offen = new Map<string, Freigabe>();
  const codes = new Map<string, Freigabe>();
  return {
    starten(daten: Record<string, unknown>): Antwort {
      const { name, country } = daten.aspsp as { name?: string; country?: string };
      const bis = (daten.access as { valid_until?: string }).valid_until ?? "";
      const bank = banken.find((b) => b.name === name && country === "DE");
      if (!bank || daten.psu_type !== "business") return fehler(422, "Unbekannte Bank oder Kontoart");
      if (daten.redirect_url !== rueckleitung) return fehler(422, "Rückleitung nicht in der Anwendung eingetragen");
      const dauer = (Date.parse(bis) - Date.now()) / 1000;
      if (!(dauer > 0 && dauer <= bank.tage * TAG)) return fehler(422, "Unzulässige Dauer der Freigabe");
      const id = randomUUID();
      offen.set(id, { bank, bis, state: String(daten.state) });
      return { status: 200, inhalt: { url: `http://127.0.0.1:${port}/bank/${id}`, authorization_id: id } };
    },
    /** „Freigeben“ leitet mit einem Code zurück, „Ablehnen“ mit einem Fehler */
    seite(id: string, wahl: string | undefined): Antwort {
      const freigabe = offen.get(id);
      if (!freigabe) return fehler(404, "Freigabe unbekannt");
      const { name } = freigabe.bank;
      if (!wahl)
        return {
          status: 200,
          html: `<!doctype html><html lang="de"><title>${name}</title><h1>${name}: Zugriff freigeben?</h1>
            <a href="/bank/${id}/ja">Freigeben</a> <a href="/bank/${id}/nein">Ablehnen</a></html>`,
        };
      offen.delete(id);
      const code = randomUUID();
      if (wahl === "ja") codes.set(code, freigabe);
      const ergebnis: Record<string, string> =
        wahl === "ja" ? { code } : { error: "access_denied", error_description: "Die Freigabe wurde bei der Bank abgelehnt." };
      return { status: 302, ziel: `${rueckleitung}?${new URLSearchParams({ state: freigabe.state, ...ergebnis })}` };
    },
    /** Ein Code gilt einmal */
    einloesen(code: string): Freigabe | undefined {
      const freigabe = codes.get(code);
      codes.delete(code);
      return freigabe;
    },
  };
}

/** Umsätze eines Kontos im Zeitraum, je Seite zwei; ein `continuation_key` gilt nur für dieselbe Abfrage */
function umsatzSeiten() {
  const seiten = new Map<string, { abfrage: string; ab: number }>();
  return ({ key, umsaetze }: EbKonto, suche: URLSearchParams): Beantwortet => {
    const [von, bis] = [suche.get("date_from") ?? "", suche.get("date_to") ?? "9999-12-31"];
    const abfrage = `${key} ${von} bis ${bis}`;
    const weiter = suche.get("continuation_key");
    const seite = weiter === null ? { abfrage, ab: 0 } : seiten.get(weiter);
    const anfrage = `Umsätze ${abfrage}${seite?.ab ? `, ab ${seite.ab + 1}` : ""}`;
    if (seite?.abfrage !== abfrage) return { anfrage, antwort: fehler(422, "Unbekannter continuation_key") };
    const passend = umsaetze.filter((u) => u.tag >= von && u.tag <= bis);
    const ende = seite.ab + UMSAETZE_JE_SEITE;
    const continuation_key = ende < passend.length ? randomUUID() : null;
    if (continuation_key) seiten.set(continuation_key, { abfrage, ab: ende });
    return { anfrage, antwort: { status: 200, inhalt: { transactions: passend.slice(seite.ab, ende).map(umsatzAntwort), continuation_key } } };
  };
}

/** Sitzungen mit ihren Konten: `uid` ist je Sitzung neu, `identification_hash` bleibt je Konto gleich */
function sitzungenMitKonten() {
  const sitzungen = new Map<string, Sitzung>();
  const umsaetze = umsatzSeiten();
  return {
    sitzungen,
    anlegen({ bank, bis }: Freigabe): Antwort {
      const id = randomUUID();
      const konten = new Map(bank.konten.map((konto) => [randomUUID(), konto]));
      sitzungen.set(id, { bank, bis, konten, widerrufen: false });
      const accounts = [...konten].map(([uid, k]) => ({
        uid,
        account_id: { iban: k.iban ?? null },
        identification_hash: `${bank.name}-${k.key}`,
        name: k.inhaber ?? null,
        details: k.bezeichnung ?? null,
        product: k.produkt ?? null,
        currency: "EUR",
      }));
      return { status: 200, inhalt: { session_id: id, aspsp: { name: bank.name, country: "DE" }, access: { valid_until: bis }, accounts } };
    },
    beenden(id: string): Beantwortet {
      const sitzung = sitzungen.get(id);
      sitzungen.delete(id);
      const antwort = sitzung ? { status: 200, inhalt: { message: "OK" } } : fehler(404, "Session not found");
      return { anfrage: `DELETE /sessions ${sitzung?.bank.name ?? "unbekannt"}`, antwort };
    },
    /** Umsätze oder Kontostand, solange die Sitzung des Kontos gilt */
    konto(uid: string, art: "transactions" | "balances", suche: URLSearchParams): Beantwortet {
      const sitzung = [...sitzungen.values()].find((s) => s.konten.has(uid));
      const k = sitzung?.konten.get(uid);
      if (!k || sitzung?.widerrufen || Date.parse(sitzung!.bis) <= Date.now())
        return { anfrage: `${art} ${k?.key ?? "unbekannt"} ohne gültige Sitzung`, antwort: fehler(401, "Session is expired") };
      return art === "transactions" ? umsaetze(k, suche) : { anfrage: `Kontostand ${k.key}`, antwort: { status: 200, inhalt: saldenAntwort(k) } };
    },
  };
}

/** Startet die API auf `port`; `rueckleitung` ist die Adresse, die in der Anwendung eingetragen ist: nur dorthin leitet die Bank zurück */
export async function enableBankingAttrappe(einstellung: Einstellung) {
  const anwendung = randomUUID();
  const { privateKey, publicKey } = schluesselpaar();
  const freigabe = freigabeBeiDerBank(einstellung);
  const { sitzungen, ...konten } = sitzungenMitKonten();
  const anfragen: string[] = [];

  async function beantworte(request: IncomingMessage): Promise<Partial<Beantwortet> & { antwort: Antwort }> {
    const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
    const [, bereich, id = "", rest] = pathname.split("/");
    // Die Seite der Bank öffnet der Browser, nicht Haben
    if (bereich === "bank") return { antwort: freigabe.seite(id, rest) };
    const anfrage = `${request.method} /${bereich}`;
    if (!angemeldet(request.headers.authorization ?? "", anwendung, publicKey)) return { anfrage: `${anfrage} abgelehnt`, antwort: fehler(401, "Invalid JWT") };
    if (anfrage === "GET /aspsps") {
      const aspsps = einstellung.banken.map(({ name, tage }) => ({ name, country: "DE", psu_types: ["business"], maximum_consent_validity: tage * TAG }));
      return { anfrage, antwort: { status: 200, inhalt: { aspsps } } };
    }
    if (anfrage === "POST /auth") return { anfrage, antwort: freigabe.starten(await rumpf(request)) };
    if (anfrage === "POST /sessions") {
      const erteilt = freigabe.einloesen(String((await rumpf(request)).code));
      return { anfrage, antwort: erteilt ? konten.anlegen(erteilt) : fehler(422, "Unbekannter oder schon eingelöster Code") };
    }
    if (anfrage === "DELETE /sessions") return konten.beenden(id);
    if (anfrage === "GET /accounts" && (rest === "transactions" || rest === "balances")) return konten.konto(id, rest, searchParams);
    return { anfrage: `${request.method} ${pathname}`, antwort: fehler(404, "nicht nachgebaut") };
  }

  const server = createServer(async (request, response) => {
    const { antwort, anfrage } = await beantworte(request);
    if (anfrage) anfragen.push(anfrage);
    const typ = antwort.html ? "text/html; charset=utf-8" : "application/json";
    response.writeHead(antwort.status, { "content-type": typ, ...(antwort.ziel ? { location: antwort.ziel } : {}) });
    response.end(antwort.html ?? JSON.stringify(antwort.inhalt ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(einstellung.port, "127.0.0.1", resolve));

  return {
    /** Was Haben seit dem Leeren gefragt hat, der Reihe nach; Konten mit ihrem `key`, Umsätze mit Zeitraum und Seite */
    anfragen,
    anwendung,
    /** Die .pem-Datei, die Enable Banking nach der Application ID nennt; `fremd`: ein gültiger Schlüssel, den die API nicht kennt */
    schluesseldatei: (fremd = false) => ({
      name: `${anwendung}.pem`,
      mimeType: "application/x-pem-file",
      buffer: Buffer.from(pem(fremd ? schluesselpaar().privateKey : privateKey)),
    }),
    /** Sitzungen, die Haben noch nicht beendet hat: Kennung und Name der Bank */
    sitzungen: () => [...sitzungen].map(([id, s]) => ({ id, bank: s.bank.name })),
    /** Der Nutzer widerruft die Freigabe im Online-Banking: Ihre Sitzungen gelten nicht mehr */
    widerrufen(bank: string) {
      for (const s of sitzungen.values()) if (s.bank.name === bank) s.widerrufen = true;
    },
    schliessen: () => new Promise((resolve) => server.close(resolve)),
  };
}
export type EnableBankingAttrappe = Awaited<ReturnType<typeof enableBankingAttrappe>>;

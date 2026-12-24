import {
  ACCOUNTS,
  EXPENSE_CATEGORIES,
  isLegacyLineOnNewInputTaxAccount,
  mitSelbstGeschuldeterSteuer,
  roundHalfAwayFromZero,
  selbstGeschuldeteSteuerzeilen,
  type AufstellungBelegQuelle,
  type Kontenrahmen,
} from "@haben/core";
import type { Journalzeile } from "./arbeitszimmer-aufstellung-abfragen.ts";
import type { Beleg, Betraege, Gruppe } from "./arbeitszimmer-belege.ts";
import { ersteBeschreibung } from "./arbeitszimmer-buchungstext.ts";

/*
 * Beträge, Anzeigespalten, Bezeichnungen und Belegquellen der Arbeitszimmer-Jahresaufstellung (#3538). Reine Rechnung ohne
 * Datenbank; die Zeilen selbst stellen arbeitszimmer-aufstellung-kostenzeilen.ts und arbeitszimmer-aufstellung.ts zusammen.
 */

/**
 * Die Konten des häuslichen Arbeitszimmers, SKR03 und SKR04 (kontenplan.ts). Ein eigenes Sachkonto (#270) kann es hier
 * nicht geben: `EXPENSE_CATEGORIES.arbeitszimmer.nicht` führt „eigenesKonto“, `ownAccountProblem` lehnt die
 * Elternkategorie ab und `ownAccountParents` führt sie nicht (ADR arbeitszimmer-eine-kategorie: 4288 und 6348 sind die
 * einzigen Konten). Deshalb genügt der Vergleich der rohen Journalzeile gegen diese zwei Nummern; eine Auflösung wie im
 * EÜR-Lauf (`resolveOwnAccount`) hätte hier nichts zu tun.
 */
export const KONTEN: string[] = [EXPENSE_CATEGORIES.arbeitszimmer.SKR03, EXPENSE_CATEGORIES.arbeitszimmer.SKR04];

/**
 * Der Steuersatz einer Aufwandszeile, wie er in ihrem Steuerschlüssel steht (`inputTaxCode`, posting.ts). Ohne Eintrag
 * bleibt der Satz offen: `keineVSt` trägt den Aufwand ohne Vorsteuerabzug, `VStAndere` einen eigenen Satz, die Schlüssel
 * nach § 13b UStG 19 % und 7 %.
 */
const STEUERSCHLUESSEL: Readonly<Record<string, number>> = { VSt19: 1900, VSt7: 700, VSt16: 1600, VSt5: 500, IGE19: 1900, IGE7: 700 };
const satzAusSchluessel = (schluessel: string | null): number | null => (schluessel === null ? null : (STEUERSCHLUESSEL[schluessel] ?? null));

/** Die Konten der abziehbaren Vorsteuer im Rahmen der Buchung (Blocker 3, Tabelle 3.1; kontenplan.ts) */
function vorsteuerKonten(kontenrahmen: Kontenrahmen): Set<string> {
  const a = ACCOUNTS[kontenrahmen];
  return new Set<string>([...Object.values(a.vorsteuer), a.vorsteuerNochNichtAbziehbar, a.vorsteuerRc, ...Object.values(a.vorsteuerIge)]);
}

/**
 * Eine Vorsteuerzeile derselben Buchung: Konto der abziehbaren Vorsteuer, aber nicht die Bestandsregel der EÜR
 * (`isLegacyLineOnNewInputTaxAccount` aus @haben/core: die 2020-Konten 16 %, 5 % und der eigene Satz zählen nur mit
 * passendem Schlüssel). Dieselbe Regel wie die EÜR, nicht eine zweite Fassung daneben.
 */
export function istVorsteuerzeile(kontenrahmen: Kontenrahmen, zeile: { account: string; taxCode: string | null }): boolean {
  return vorsteuerKonten(kontenrahmen).has(zeile.account) && !isLegacyLineOnNewInputTaxAccount(kontenrahmen, zeile);
}

/** Kein Betrag aus einer Position: die nicht abziehbare Vorsteuer neben dem Netto (§ 15 Abs. 4 UStG) */
const OHNE: Betraege = { netto: 0, steuer: 0, privat: 0 };

/** Mehrere Gruppen als eine, mit der ersten Beschreibung */
export function zusammen(gruppen: readonly (Betraege & { beschreibung: string })[]): Betraege & { beschreibung: string } {
  const summe = (feld: keyof Betraege) => gruppen.reduce((s, g) => s + g[feld], 0);
  return { netto: summe("netto"), steuer: summe("steuer"), privat: summe("privat"), beschreibung: ersteBeschreibung(gruppen.map((g) => g.beschreibung)) };
}

const betragDer = (zeile: Journalzeile): number => zeile.debit - zeile.credit;

/**
 * Der Betrag einer Zeile, im Vorzeichen der Zeile: `offen` heißt, zwei Gruppen tragen denselben Betrag (#3000);
 * `ohnePosition`, keine Gruppe bildet ihn mit Netto und Steuer
 */
export interface Zuordnung {
  betraege: Betraege;
  beschreibung: string;
  offen: boolean;
  ohnePosition: boolean;
}

/** Die Gruppe zu einer Zeile. Trägt die Zeile ihren Betrag umgedreht (Storno), dreht sie alle Beträge mit. */
function gefunden(gruppe: Betraege & { beschreibung: string }, gebucht: number, linie: number): Zuordnung {
  const { netto, steuer, privat, beschreibung } = gruppe;
  const betraege = gebucht * linie < 0 ? { netto: 0 - netto, steuer: 0 - steuer, privat: 0 - privat } : { netto, steuer, privat };
  return { betraege, beschreibung, offen: false, ohnePosition: false };
}

/**
 * Die Beträge einer Buchungszeile. Das Journal bildet je Konto, Steuerschlüssel und Kostenstelle eine Aufwandszeile
 * (`sammleAufwandszeilen`, document-split.ts), der Beleg hält dieselben Gruppen aus seinen Positionen (bei einer
 * Abrechnung aus ihrem Saldo, arbeitszimmer-belege.ts): Netto, Steuer und die Entnahme dieser Gruppe gehören zu dieser
 * Zeile, nicht die Summe des Steuersatzes — sonst trüge jede Zeile zweier Kostenstellen den ganzen Privatanteil. Den Satz
 * nennt der Steuerschlüssel (VSt19, VSt7 …); ohne ihn bucht das Journal je Satz `Netto + Steuer` (`keineVSt`, etwa ohne
 * Vorsteuerabzug), und die Zeile gehört zu der Gruppe mit ihrem Betrag. Hat eine Buchung nur eine Zeile auf dem Konto,
 * trägt diese den ganzen Beleg — aber nur, wenn ihr Betrag zu ihm passt: mit Satz im Schlüssel sein Netto, unter
 * `keineVSt` Netto und Steuer zusammen. Sonst trägt sie keinen Betrag aus dem Beleg.
 *
 * Ohne Satz im Schlüssel entscheidet der Betrag, und er entscheidet nur, wenn er es belegt: genau eine Gruppe trifft ihn
 * genau, oder genau eine liegt im Cent-Spielraum. Zwei Gruppen mit demselben Betrag (etwa 19 % und 0 % nebeneinander unter
 * `keineVSt`) lassen sich aus dem Journal nicht auseinanderhalten; dann trägt die Zeile keinen dieser Beträge und das Blatt
 * sagt es, statt dass sie still die erste Gruppe übernimmt (#3000).
 */
function betraegeDerZeile(beleg: Beleg, zeile: Journalzeile, buchung: readonly Journalzeile[], selbstGeschuldet: boolean): Zuordnung {
  const satz = satzAusSchluessel(zeile.taxCode);
  const linie = betragDer(zeile);
  const betrag = Math.abs(linie);
  if (buchung.length === 1) {
    // Ein Cent Spiel wie unten, weil die Steuer je Satz gerundet wird
    const erwartet = zeile.taxCode === "keineVSt" ? beleg.ganz.netto + beleg.ganz.steuer : beleg.ganz.netto;
    const satzPasst = satz === null || beleg.gruppen.some((g) => g.satz === satz);
    if (satzPasst && Math.abs(Math.abs(erwartet) - betrag) <= 1) return gefunden(beleg.ganz, erwartet, linie);
    return { betraege: OHNE, beschreibung: "", offen: false, ohnePosition: true };
  }
  const eigene = beleg.gruppen.filter((g) => g.kost1 === zeile.kost1 && g.kost2 === zeile.kost2);
  if (satz !== null) {
    // Der Satz im Schlüssel benennt die Gruppe; nennt er zwei, ist auch das kein Beleg für eine davon
    const treffer = eigene.filter((g) => g.satz === satz);
    if (treffer.length === 1) return gefunden(treffer[0]!, treffer[0]!.netto, linie);
    return { betraege: OHNE, beschreibung: "", offen: treffer.length > 1, ohnePosition: treffer.length === 0 };
  }
  if (selbstGeschuldet) return zuordnungAmNetto(beleg, eigene, zeile, buchung);
  const gebucht = (g: Betraege) => g.netto + g.steuer;
  // Ein Cent Spiel, weil die Steuer je Satz gerundet wird
  const kandidaten = eigene.filter((g) => Math.abs(Math.abs(gebucht(g)) - betrag) <= 1);
  // Gibt es einen genauen Treffer, entscheidet er: Die Zeile trägt den Betrag dieser Gruppe centgenau, eine zweite liegt
  // nur im Spielraum daneben. Bleiben zwei genaue oder zwei ungenaue Treffer, entscheidet nichts mehr.
  const genau = kandidaten.filter((g) => Math.abs(gebucht(g)) === betrag);
  const eindeutig = genau.length === 1 ? genau[0] : kandidaten.length === 1 ? kandidaten[0] : undefined;
  if (eindeutig) return gefunden(eindeutig, gebucht(eindeutig), linie);
  const beschreibung = kandidaten.length > 1 ? kandidaten[0]!.beschreibung : "";
  return { betraege: OHNE, beschreibung, offen: kandidaten.length > 1, ohnePosition: kandidaten.length === 0 };
}

/**
 * Die Beträge einer Zeile bei selbst geschuldeter Steuer: Sie trägt das Netto, der Schlüssel nach § 13b UStG nennt keinen
 * Satz. Der einzigen Zeile einer Kostenstelle gehören alle ihre Gruppen, neben einer zweiten Kategorie bucht das Journal
 * mehrere Sätze so (`sammleAufwandszeilen`). Sonst hat jede Gruppe ihre Zeile, erkannt am Netto mit Vorzeichen. Haben zwei
 * Sätze dasselbe Netto, bekommt jede Zeile eine: Welche, ist gleich, denn die Steuer kommt erst auf dem Blatt dazu.
 */
function zuordnungAmNetto(beleg: Beleg, eigene: readonly Gruppe[], zeile: Journalzeile, buchung: readonly Journalzeile[]): Zuordnung {
  const linie = betragDer(zeile);
  const geschwister = buchung.filter((z) => z.kost1 === zeile.kost1 && z.kost2 === zeile.kost2);
  // Ein Storno dreht die Zeilen der Buchung um, nicht die Positionen des Belegs; das zeigt die Summe der Buchung
  const gedreht = buchung.reduce((summe, z) => summe + betragDer(z), 0) * beleg.ganz.netto < 0;
  const treffer = (geschwister.length === 1 ? [zusammen(eigene)] : eigene).filter((g) => g.netto === (gedreht ? -linie : linie));
  const gruppe = treffer[geschwister.filter((z) => betragDer(z) === linie).indexOf(zeile)];
  return gruppe ? gefunden(gruppe, gruppe.netto, linie) : { betraege: OHNE, beschreibung: "", offen: false, ohnePosition: true };
}

/** Eine Buchungszeile mit Aufwand für das Arbeitszimmer: ihr Platz in den Zeilen des Belegs und was der Beleg zu ihr nennt */
export interface Aufwandszeile {
  index: number;
  konto: string;
  linie: number;
  zuordnung: Zuordnung | null;
}

/**
 * Die Zeilen mit Aufwand für das Arbeitszimmer. Selbst geschuldete Steuer (§ 13b UStG, innergemeinschaftlicher Erwerb) ist
 * keiner, auch wo sie ohne Vorsteuerabzug auf demselben Konto steht: Sie geht mit der Voranmeldung ans Finanzamt und zählt
 * in der Anlage EÜR dort (Anleitung 2026, Zeilen 58 und 59). Auf dem Blatt steht sie in „USt betr.“ ihrer Nettozeile.
 */
export function aufwandszeilen(kr: Kontenrahmen, zeilen: readonly Journalzeile[], beleg: Beleg | undefined): Aufwandszeile[] {
  const selbstGeschuldet = mitSelbstGeschuldeterSteuer(zeilen);
  const steuerzeile = selbstGeschuldeteSteuerzeilen(kr, zeilen);
  const aufwand = zeilen.flatMap((zeile, index) => (KONTEN.includes(zeile.account) && !steuerzeile[index] ? [{ zeile, index }] : []));
  return aufwand.map(({ zeile, index }) => {
    const buchung = aufwand.flatMap((a) => (a.zeile.entryId === zeile.entryId ? [a.zeile] : []));
    const zuordnung = beleg ? betraegeDerZeile(beleg, zeile, buchung, selbstGeschuldet) : null;
    return { index, konto: zeile.account, linie: betragDer(zeile), zuordnung };
  });
}

/** Die Anzeigespalten Betr. netto, USt betr., Betr. brutto und Privat brutto einer Zeile */
export interface Anzeige {
  netto: number;
  steuer: number;
  brutto: number;
  privat: number;
}

/**
 * Anteile der Arbeitszimmer-Zeilen an einer Zahlung, zusammen genau der Betrag der Anlage EÜR: Sie rundet Zeilen, die sich
 * nur in der Kostenstelle unterscheiden, als eine und Belege ohne vollen Vorsteuerabzug über das Nebenbuch je Position. Der
 * Rest geht auf die größte Zeile. Mehr als `spielraum` ist keine Rundung: Dann bleiben die Anteile, und der Abgleich-Hinweis nennt die Differenz.
 */
export function wieInDerEuer(zeilen: readonly { index: number; linie: number; anteil: number }[], euer: number, spielraum: number): Map<number, number> {
  const differenz = euer - zeilen.reduce((summe, z) => summe + z.anteil, 0);
  const rest = Math.abs(differenz) <= spielraum ? differenz : 0;
  const groesste = zeilen.reduce((best, z) => (Math.abs(z.linie) > Math.abs(best.linie) ? z : best));
  return new Map(zeilen.map((z) => [z.index, z === groesste ? z.anteil + rest : z.anteil]));
}

/** Kumulativer Anteil eines Ereignisses an einem vollen Betrag einer Belegzeile (Blocker 2.3) */
function anteilig(feld: number, linie: number, bisher: number, danach: number): number {
  if (linie === 0) return 0;
  return roundHalfAwayFromZero((feld * danach) / linie) - roundHalfAwayFromZero((feld * bisher) / linie);
}

/**
 * Die Spalten einer Teilzahlungszeile aus dem vollen Betrag der Belegzeile und dem kumulierten Anteil (Blocker 2.3).
 * `ohnePosition` steht in den Spalten mit 0,00 € — ihr Betrag ist kein Bruttobetrag einer Position, sondern die zusätzlich
 * gebuchte nicht abziehbare Vorsteuer (§ 15 Abs. 4 UStG), die sonst doppelt in Betr. brutto/Gesamt zählte; er steht in
 * E6003101 und wird im Hinweis genannt. `offen` trägt ihren gebuchten Anteil unter Betr. brutto, weil er ein Bruttobetrag
 * einer nicht zuordenbaren Position ist.
 */
export function anzeigeFuerTeil(zuordnung: Zuordnung | null, linie: number, bisher: number, danach: number, anteilBetrieblich: number): Anzeige {
  if (!zuordnung) return { netto: anteilBetrieblich, steuer: 0, brutto: anteilBetrieblich, privat: 0 };
  if (zuordnung.ohnePosition) return { netto: 0, steuer: 0, brutto: 0, privat: 0 };
  if (zuordnung.offen) return { netto: 0, steuer: 0, brutto: anteilBetrieblich, privat: 0 };
  const netto = anteilig(zuordnung.betraege.netto, linie, bisher, danach);
  const steuer = anteilig(zuordnung.betraege.steuer, linie, bisher, danach);
  const privat = anteilig(zuordnung.betraege.privat, linie, bisher, danach);
  return { netto, steuer, brutto: netto + steuer, privat };
}

/** Die Spalten einer voll gebuchten Zeile: dieselben Regeln wie bei der Teilzahlung, ohne Aufteilung */
export function anzeigeVoll(zuordnung: Zuordnung | null, betrieblich: number): Anzeige {
  if (!zuordnung) return { netto: betrieblich, steuer: 0, brutto: betrieblich, privat: 0 };
  if (zuordnung.ohnePosition) return { netto: 0, steuer: 0, brutto: 0, privat: 0 };
  if (zuordnung.offen) return { netto: 0, steuer: 0, brutto: betrieblich, privat: 0 };
  const { netto, steuer, privat } = zuordnung.betraege;
  return { netto, steuer, brutto: netto + steuer, privat };
}

/** Bezeichnung einer Zeile: Gruppenbeschreibung → Dauerbeleg-Name → Lieferant → fester Ersatztext (#3519) */
export function bezeichnungAus(zuordnung: Zuordnung | null, beleg: Beleg | undefined): string {
  const text = zuordnung?.beschreibung ?? "";
  if (text.trim() !== "") return text;
  if ((beleg?.dauerbelegName ?? "").trim() !== "") return beleg!.dauerbelegName!;
  if ((beleg?.supplierName ?? "").trim() !== "") return beleg!.supplierName;
  return "Aufwendungen für das häusliche Arbeitszimmer";
}

/** Die Belegquelle eines Dokuments aus den geladenen Metadaten; ohne Beleg bleiben die Angaben leer */
export function quelleFuerDokument(dokumentId: string, beleg: Beleg | undefined): AufstellungBelegQuelle {
  // #3745: Die Gruppenbeschreibungen stehen zusätzlich zur einen `beschreibung` an der Quelle; leere entfallen
  const bezeichnungen = [...new Set((beleg?.gruppen ?? []).map((g) => g.beschreibung.trim()).filter((t) => t !== ""))];
  return {
    id: dokumentId,
    // #3579: Maßgeblich ist die Quelldatei (`documents.sha256`), nicht die Dauerbeleg-Vorlage; alle
    // Rollen und Perioden derselben Datei teilen sich eine Kennung. Ohne Beleg steht die Buchung für sich selbst.
    quelldokument: beleg?.quelldokument ?? dokumentId,
    rechnungsnummer: beleg?.invoiceNumber ?? null,
    dateiname: beleg?.dateiname ?? null,
    belegdatum: beleg?.documentDate ?? null,
    lieferant: beleg?.supplierName ?? null,
    vorlagenname: beleg?.dauerbelegName ?? null,
    beschreibung: beleg?.beschreibung ?? null,
    ...(bezeichnungen.length > 0 ? { bezeichnungen } : {}),
    dokumentId,
  };
}

/** Die Belegquelle einer Buchung ohne Dokument (manuell, Import, Konto ohne Beleg) */
export function quelleOhneDokument(schluessel: string): AufstellungBelegQuelle {
  return {
    id: schluessel,
    quelldokument: schluessel,
    rechnungsnummer: null,
    dateiname: null,
    belegdatum: null,
    lieferant: null,
    vorlagenname: null,
    beschreibung: null,
    dokumentId: null,
  };
}

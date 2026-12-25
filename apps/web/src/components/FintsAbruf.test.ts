import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { alleGrund, nichtAbgerufen, useFintsAbruf, wartetAuf, zeilenGrund } from "./FintsAbruf.tsx";

// Die Server-Funktionen brauchen die Umgebung der App; geprüft werden hier nur die Sätze
vi.mock("../server/functions/fints.ts", () => ({ cancelFints: {}, connectFints: {}, continueFints: {}, disconnectFints: {}, syncFints: {} }));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ invalidate: async () => {} }) }));
vi.mock("@tanstack/react-start", () => ({ useServerFn: () => async () => ({}) }));

type Verbindung = Parameters<typeof zeilenGrund>[0];

/** Verbindung mit den Feldern, die der Grund liest; ibans sind ihre Konten in dieser Reihenfolge */
const verbindung = (id: string, bankName: string, ibans: string[] = []): Verbindung =>
  ({ id, bankName, status: "aktiv", accounts: ibans.map((iban) => ({ iban, name: `${bankName} Girokonto …${iban.slice(-4)}` })) }) as unknown as Verbindung;

const giro = verbindung("a", "Testbank", ["DE02120300000000202051", "DE12500105170648489890"]);
const zweiterZugang = verbindung("b", "Testbank", ["DE62370400440532013001"]);
const zweitbank = verbindung("c", "Zweitbank", ["DE39500105175407324924"]);
const ruhig = { verbinden: false, offen: null, busy: null, alleLaeuft: false };
const freigabe = (fuer: string) => ({ fuer, schritt: {} as never });

describe("Grund gesperrter FinTS-Knöpfe: Name der Verbindung (#1677)", () => {
  it("nennt eine Bank, die nur einmal verbunden ist, allein beim Namen", () => {
    expect(wartetAuf([giro, zweitbank], { ...ruhig, offen: freigabe("a") })).toBe("die Freigabe für Testbank gesendet oder abgebrochen ist");
  });

  it("unterscheidet zwei Verbindungen mit demselben Banknamen an der Endung der IBAN ihres ersten Kontos", () => {
    const alle = [zweiterZugang, zweitbank, giro];
    expect(wartetAuf(alle, { ...ruhig, offen: freigabe("a") })).toBe("die Freigabe für Testbank …2051 gesendet oder abgebrochen ist");
    expect(wartetAuf(alle, { ...ruhig, busy: "b" })).toBe("der Abruf für Testbank …3001 fertig ist");
  });

  it("bleibt beim Banknamen, wenn die Verbindung keine Konten hat", () => {
    const ohneKonten = verbindung("d", "Testbank");
    expect(wartetAuf([ohneKonten, giro], { ...ruhig, offen: freigabe("d") })).toBe("die Freigabe für Testbank gesendet oder abgebrochen ist");
  });
});

describe("Grund gesperrter FinTS-Knöpfe beim Trennen (#1677)", () => {
  const alle = [zweiterZugang, zweitbank, giro];
  const trennt = { ...ruhig, busy: "x-b" };

  it("nennt an den übrigen Zeilen alle Knöpfe, an der trennenden keinen", () => {
    expect(zeilenGrund(zweitbank, alle, trennt)).toEqual({
      text: "„Trennen“, „Zugang ändern“ und „Jetzt abrufen“ gehen wieder, sobald die Verbindung zu Testbank …3001 getrennt ist.",
      trennen: true,
    });
    expect(zeilenGrund(zweiterZugang, alle, trennt)).toBeNull();
  });

  it("sperrt „Über FinTS verbinden“ nicht", () => {
    expect(wartetAuf(alle, trennt)).toBeNull();
  });

  it("nennt bei offenem Formular oben „Trennen“ in einem zweiten Satz", () => {
    expect(zeilenGrund(zweitbank, alle, { ...trennt, verbinden: true })).toEqual({
      text:
        "„Zugang ändern“ und „Jetzt abrufen“ gehen wieder, sobald das Verbinden über FinTS oben fertig oder abgebrochen ist. " +
        "„Trennen“ geht wieder, sobald die Verbindung zu Testbank …3001 getrennt ist.",
      trennen: true,
    });
  });

  it("ohne Trennen bleibt der Grund beim offenen Formular, wie er war", () => {
    expect(zeilenGrund(zweitbank, alle, { ...ruhig, verbinden: true })).toEqual({
      text: "„Zugang ändern“ und „Jetzt abrufen“ gehen wieder, sobald das Verbinden über FinTS oben fertig oder abgebrochen ist.",
      trennen: false,
    });
  });
});

describe("Grund beim Trennen ohne FINTS_PRODUKT_ID (Review #1693)", () => {
  // Ohne Registrierungsnummer zeigt eine Zeile nur „Trennen“; der Grund darf keine Knöpfe nennen, die es nicht gibt
  it("nennt an den übrigen Zeilen nur „Trennen“", () => {
    const html = renderToStaticMarkup(createElement(Gruende, { connections: [zweiterZugang, zweitbank, giro], busy: "x-b" }));
    expect(html).toContain("„Trennen“ geht wieder, sobald die Verbindung zu Testbank …3001 getrennt ist.");
    expect(html).not.toContain("„Jetzt abrufen“");
    expect(html).not.toContain("„Zugang ändern“");
  });
});

describe("Solange „Alle abrufen“ läuft (#3863)", () => {
  const alle = [zweitbank, giro];
  const grund = { text: "„Trennen“, „Zugang ändern“ und „Jetzt abrufen“ gehen wieder, sobald „Alle abrufen“ fertig ist.", trennen: true };

  it("warten die Knöpfe jeder Bank, auch bevor FinTS an der Reihe ist", () => {
    for (const c of alle) expect(zeilenGrund(c, alle, { ...ruhig, alleLaeuft: true })).toEqual(grund);
  });

  it("bleibt der Grund an jeder Zeile gleich, während eine Bank nach der anderen drankommt", () => {
    for (const c of alle) expect(zeilenGrund(c, alle, { ...ruhig, alleLaeuft: true, busy: "c" })).toEqual(grund);
  });

  it("wartet auch „Über FinTS verbinden“", () => {
    expect(wartetAuf(alle, { ...ruhig, alleLaeuft: true })).toBe("„Alle abrufen“ fertig ist");
  });
});

describe("Grund am gesperrten „Alle abrufen“ (#3863)", () => {
  const alle = [zweitbank, giro];

  it("nennt das offene Formular „Über FinTS verbinden“, auch wenn die Bank dort auf einen Schritt wartet", () => {
    const satz = "„Alle abrufen“ geht wieder, sobald das Verbinden über FinTS fertig oder abgebrochen ist.";
    expect(alleGrund(alle, { ...ruhig, verbinden: true })).toBe(satz);
    expect(alleGrund(alle, { ...ruhig, verbinden: true, offen: freigabe("neu") })).toBe(satz);
  });

  it("nennt die Bank, deren Freigabe offen ist", () => {
    expect(alleGrund(alle, { ...ruhig, offen: freigabe("a") })).toBe(
      "„Alle abrufen“ geht wieder, sobald die Freigabe für Testbank gesendet oder abgebrochen ist.",
    );
  });

  it("schweigt ohne offenen Vorgang und solange nur ein Abruf läuft", () => {
    expect(alleGrund(alle, ruhig)).toBeNull();
    expect(alleGrund(alle, { ...ruhig, busy: "a" })).toBeNull();
    expect(alleGrund(alle, { ...ruhig, alleLaeuft: true, busy: "a" })).toBeNull();
  });
});

describe("Satz zu den Banken, die nach „Alle abrufen“ fehlen (#3863)", () => {
  it("nennt sie in der Reihenfolge der Zeilen", () => {
    expect(nichtAbgerufen(["a"], [zweitbank, giro])).toBe("Testbank noch nicht abgerufen. Hole sie mit „Jetzt abrufen“.");
    expect(nichtAbgerufen(["a", "c"], [zweitbank, giro])).toBe("Zweitbank und Testbank noch nicht abgerufen. Hole sie mit „Jetzt abrufen“.");
  });

  it("schweigt, wenn keine fehlt oder die fehlende inzwischen getrennt ist oder den Zugang abgelehnt hat", () => {
    expect(nichtAbgerufen([], [zweitbank, giro])).toBeNull();
    expect(nichtAbgerufen(["a"], [zweitbank])).toBeNull();
    expect(nichtAbgerufen(["a"], [zweitbank, { ...giro, status: "fehler" }])).toBeNull();
  });

  it("unterscheidet zwei Banken mit demselben Namen an der Endung der IBAN", () => {
    expect(nichtAbgerufen(["a", "b", "c"], [zweiterZugang, zweitbank, giro])).toBe(
      "Testbank …3001, Zweitbank und Testbank …2051 noch nicht abgerufen. Hole sie mit „Jetzt abrufen“.",
    );
  });
});

/** Gründe aller Zeilen ohne FINTS_PRODUKT_ID, wie die Seite Verbindungen sie aus dem Hook liest (#1951) */
function Gruende({ connections, busy }: { connections: Verbindung[]; busy: string }) {
  const f = useFintsAbruf({ configured: false, connections } as never, {
    verbinden: false,
    setVerbinden: () => {},
    vorlage: null,
    setVorlage: () => {},
    neuVerbinden: () => {},
    offen: null,
    setOffen: () => {},
    busy,
    setBusy: () => {},
    alleLaeuft: false,
    setAlleLaeuft: () => {},
  });
  return createElement("p", null, connections.map((c) => f.grund(c)?.text ?? "").join(" | "));
}

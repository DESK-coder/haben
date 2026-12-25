import { formatEuro, unterschreitung, unterschreitungText, type Vorschau } from "@haben/core";
import type { ReactNode } from "react";
import { formatDate } from "../lib/format.ts";
import type { Kontostaende } from "../server/modules/liquiditaet/index.ts";

/*
 * Kennzahlen der Liquiditätsvorschau (#1381) und der Hinweis auf den Mindestbestand. Mit einem Szenario (#2539) steht sein
 * Wert unter dem ohne Szenario, damit beide nebeneinander zu lesen sind.
 */

/** „1 Konto“, „3 Konten“: Konten im Bestand mit bekanntem Stand */
function anzahlKonten(konten: Kontostaende): string {
  const n = konten.konten.filter((k) => k.zweck !== "ruecklage" && k.stand !== null).length;
  return `${n} ${n === 1 ? "Konto" : "Konten"}`;
}

const farbe = (cent: number) => (cent < 0 ? " betrag-negativ" : "");

function Karte({ label, cent, detail, children }: { label: string; cent: number; detail: string; children?: ReactNode }) {
  return (
    <div className="card">
      <div className="kpi-label">{label}</div>
      <div className={`kpi-value${farbe(cent)}`}>{formatEuro(cent)}</div>
      <div className="small muted">{detail}</div>
      {children}
    </div>
  );
}

function ImSzenario({ cent, detail }: { cent: number; detail: string }) {
  return (
    <div className="small liq-im-szenario">
      Im Szenario <strong className={farbe(cent).trim() || undefined}>{formatEuro(cent)}</strong> <span className="muted">{detail}</span>
    </div>
  );
}

export function LiquiditaetKennzahlen({ vorschau, szenario, konten }: { vorschau: Vorschau; szenario: Vorschau | null; konten: Kontostaende }) {
  const tief = (v: Vorschau) => ({ cent: v.tiefpunkt.stand, detail: `am ${formatDate(v.tiefpunkt.datum)}` });
  const ende = (v: Vorschau) => ({ cent: v.ende, detail: `am ${formatDate(v.bis)}` });
  return (
    <div className="grid-4 liq-kennzahlen">
      <Karte label="Kontostand heute" cent={vorschau.start} detail={anzahlKonten(konten)} />
      <Karte label="Tiefpunkt" {...tief(vorschau)}>
        {szenario && <ImSzenario {...tief(szenario)} />}
      </Karte>
      <Karte label="Am Ende" {...ende(vorschau)}>
        {szenario && <ImSzenario {...ende(szenario)} />}
      </Karte>
      <Karte label="Rücklage" cent={konten.ruecklage} detail="nicht im Kontostand" />
    </div>
  );
}

/** Erster Tag im Horizont unter dem Mindestbestand (#1381), ohne und mit Szenario; nichts, solange der Stand darüber bleibt */
export function MindestbestandHinweis({ vorschau, szenario, mindestbestand }: { vorschau: Vorschau; szenario: Vorschau | null; mindestbestand: number }) {
  const satz = (v: Vorschau | null) => {
    const w = v && unterschreitung(v, mindestbestand);
    if (!w) return null;
    const { titel, detail } = unterschreitungText(w);
    return `${titel}. ${detail}.`;
  };
  const basis = satz(vorschau);
  const mit = satz(szenario);
  if (!basis && !mit) return null;
  return (
    <div className="banner" role="note">
      {basis && <div>{basis}</div>}
      {mit && <div>Im Szenario: {mit}</div>}
    </div>
  );
}

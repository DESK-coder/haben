import { type BasisPoints, type Cents, formatEuro, taxOf } from "@haben/core";
import { Link } from "@tanstack/react-router";
import { Icon } from "../../../components/Icon.tsx";
import { ABLEGEN_GRUND, VORLAGE_HINWEIS } from "../../../lib/belegliste.ts";
import { formatDate } from "../../../lib/format.ts";
import type { Detail } from "./-beleg-vorschau.tsx";

/*
 * Vorlagegrundlagen auf der Belegseite (#3298): „Vorlage: …“ mit Verweis auf den Dauerbeleg, „Abgelegt …“ mit Grund,
 * Datum und „Rückgängig“, und statt der Positionsliste der Abschlag laut Schreiben. Die Positionen bleiben gespeichert
 * (Entscheidung 10, Runde 4), werden aber hier nicht gezeigt und sind nicht buchbar.
 */

/** Freitext aus `abgelegt_grund` lesbar: fester Wert oder „kein_buchungsbeleg: Freitext“ */
export function ablegenGrundText(grund: string | null): string {
  if (!grund || grund === ABLEGEN_GRUND) return "";
  if (grund.startsWith(`${ABLEGEN_GRUND}: `)) return grund.slice(ABLEGEN_GRUND.length + 2);
  return grund;
}

/** Verweise auf die Dauerbelege zur selben Datei; ohne Treffer „Dauerbeleg“ */
function VorlageListe({ vorlagen }: { vorlagen: Detail["vorlagen"] }) {
  if (vorlagen.length === 0) return <>Dauerbeleg</>;
  return (
    <>
      {vorlagen.map((v, i) => (
        <span key={v.id}>
          {i > 0 && ", "}
          <Link to="/dauerbelege/$id" params={{ id: v.id }}>
            {v.name}
          </Link>
        </span>
      ))}
    </>
  );
}

/** Banner „Vorlage: …“, als eigene Komponente, weil es bei Vorlagegrundlage und echten Belegen erscheint */
function VorlageBanner({ vorlagen, hinweis }: { vorlagen: Detail["vorlagen"]; hinweis: boolean }) {
  return (
    <div className="banner banner-info" role="status">
      <Icon name="info" />
      <span>
        Vorlage: <VorlageListe vorlagen={vorlagen} />
        {hinweis && <>. {VORLAGE_HINWEIS}</>}
      </span>
    </div>
  );
}

/** Hinweise über dem Formular: Kette zur Vorlage oder Ablage mit Rückgängig-Knopf */
export function VorlageHinweise({ data, inhaber, busy, onRueckgaengig }: { data: Detail; inhaber: boolean; busy: boolean; onRueckgaengig: () => void }) {
  const doc = data.document;
  if (data.zustand === "in_vorlage") {
    return <VorlageBanner vorlagen={data.vorlagen} hinweis />;
  }
  const verweis = doc.recurringDocumentId === null && data.vorlagen.length > 0 ? <VorlageBanner vorlagen={data.vorlagen} hinweis={false} /> : null;
  if (data.zustand === "abgelegt") {
    const angaben = [ablegenGrundText(doc.abgelegtGrund), doc.abgelegtAm ? `am ${formatDate(doc.abgelegtAm)}` : ""].filter(Boolean).join(", ");
    return (
      <>
        <div className="banner" role="status">
          <Icon name="info" />
          <span>
            Abgelegt als kein Buchungsbeleg{angaben ? ` (${angaben})` : ""}. Der Beleg bleibt im Archiv und als Anlage erhalten.
            {inhaber && (
              <>
                {" "}
                <button type="button" className="btn btn-sm" disabled={busy} onClick={onRueckgaengig}>
                  Rückgängig
                </button>
              </>
            )}
          </span>
        </div>
        {verweis}
      </>
    );
  }
  return verweis;
}

/*
 * Was statt der Positionsliste einer Vorlagegrundlage steht (#3298): bei „In Vorlage übernommen“ der Abschlag laut
 * Schreiben, bei „Abgelegt“ nur der Hinweis, dass der Beleg nicht gebucht wird. Ablegen trifft jedes offene Original,
 * auch ohne Abschlag und ohne Dauerbeleg; „Abschlag laut Schreiben“ und „gebucht wird über den Dauerbeleg“ gelten dort
 * nicht.
 */
export function OhnePositionen({ zustand, doc, zeilen }: { zustand: Detail["zustand"]; doc: Detail["document"]; zeilen: Detail["abschlag"] }) {
  if (zustand === "in_vorlage") return <AbschlagLautSchreiben doc={doc} zeilen={zeilen} />;
  return (
    <section className="card stack" aria-label="Abgelegt">
      <p className="small muted" style={{ margin: 0 }}>
        Keine Buchungspositionen: Der Beleg wird nicht gebucht.
      </p>
    </section>
  );
}

/** Brutto einer Belegzeile aus Netto und Steuersatz in Basispunkten */
function zeilenBrutto(z: { netto: Cents; satz: BasisPoints }): Cents {
  return z.netto + taxOf(z.netto, z.satz);
}

/**
 * Klammerzusatz hinter dem Betrag: Nennt die Auslesung denselben Abschlag mehrfach, stehen statt einer Liste gleicher
 * Zeilen nur Anzahl und Betrag, etwa `(12 × 121,00 €)` für zwölf Monatsabschläge (#3298). Die Summe muss zum Betrag
 * laut Schreiben passen; sonst bleibt die Klammer weg.
 */
export function abschlagKlammer(doc: { gross: Cents }, zeilen: { netto: Cents; satz: BasisPoints }[]): string | null {
  const erste = zeilen[0];
  if (zeilen.length < 2 || !erste) return null;
  const brutto = zeilenBrutto(erste);
  if (brutto <= 0 || zeilen.some((z) => zeilenBrutto(z) !== brutto)) return null;
  if (brutto * zeilen.length !== doc.gross) return null;
  return `(${zeilen.length} × ${formatEuro(brutto)})`;
}

/**
 * Statt der Positionsliste einer Vorlagegrundlage: Betrag, Laufzeit und Abschlag laut Schreiben aus der KI-Auslesung
 * (#3298). Die gespeicherten Splits bleiben unsichtbar.
 */
export function AbschlagLautSchreiben({ doc, zeilen }: { doc: Detail["document"]; zeilen: Detail["abschlag"] }) {
  const laufzeit =
    doc.serviceFrom || doc.serviceTo
      ? [doc.serviceFrom ? formatDate(doc.serviceFrom) : "", doc.serviceTo ? formatDate(doc.serviceTo) : ""].filter(Boolean).join("–")
      : "";
  const klammer = abschlagKlammer(doc, zeilen);
  const hatBetrag = Math.abs(doc.gross) > 0;
  return (
    <section className="card stack" aria-label={hatBetrag ? "Abschlag laut Schreiben" : "Vorlagegrundlage"}>
      <p className="small muted" style={{ margin: 0 }}>
        Vorlagegrundlage
      </p>
      {hatBetrag && (
        <p style={{ margin: 0 }}>
          Abschlag laut Schreiben: <strong>{formatEuro(doc.gross)}</strong>
          {klammer && <span> {klammer}</span>}
          {laufzeit && <span> · Laufzeit: {laufzeit}</span>}
        </p>
      )}
      <p className="small muted" style={{ margin: 0 }}>
        Keine Buchungspositionen: Der Beleg wird nicht gebucht, gebucht wird über den Dauerbeleg.
      </p>
    </section>
  );
}

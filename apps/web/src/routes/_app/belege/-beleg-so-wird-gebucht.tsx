import { formatEuro, type Cents } from "@haben/core";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState } from "react";
import { EinklappAbschnitt } from "../../../components/firma/EinklappAbschnitt.tsx";
import { ScrollTable } from "../../../components/ScrollTable.tsx";
import { formatDate } from "../../../lib/format.ts";
import { previewDocumentBooking } from "../../../server/functions/documents.ts";
import { documentInput, saetzeOhnePosition } from "./-beleg-pruefung.ts";
import { ohnePositionFehler } from "./-beleg-satz-vom-beleg.ts";
import { RUNDUNG_MINDESTNUTZUNG } from "./-beleg-vorsteuer.ts";
import type { Detail } from "./-beleg-vorschau.tsx";
import type { DocumentFormState } from "./-beleg-zustand.ts";

/*
 * „So wird gebucht“ (#1975): unter den Positionen, zugeklappt wie „Zum Überweisen“. Aufgeklappt rechnet der Server aus dem
 * Stand des Formulars die Buchungen, mit denen Haben den Beleg buchen würde (buchungsvorschau.ts), und rechnet nach jeder
 * Änderung neu; gespeichert wird dabei nichts. Lässt sich so nicht buchen, steht der Grund da, auch der, den nur das
 * Formular kennt (ein Satz ohne Position oder ein beim Runden verlorener Privatanteil über 90 %).
 */

type Ergebnis = Awaited<ReturnType<typeof previewDocumentBooking>>;
type Buchung = Extract<Ergebnis, { buchungen: unknown }>["buchungen"][number];

/** Wartezeit nach einer Eingabe, bevor neu gerechnet wird */
const NACH_EINGABE_MS = 300;

/** Ob der Abschnitt offen ist; die Seite hält es, damit er das Neuaufsetzen des Formulars nach dem Speichern übersteht */
export interface Aufgeklappt {
  offen: boolean;
  setOffen: (offen: boolean) => void;
}

export function SoWirdGebucht({ f, data, aufgeklappt }: { f: DocumentFormState; data: Detail; aufgeklappt: Aufgeklappt }) {
  const { offen, setOffen } = aufgeklappt;
  // Das Ergebnis mit der Eingabe, für die es gerechnet ist: Weicht sie ab, ist es veraltet
  const [stand, setStand] = useState<{ fuer: string; ergebnis: Ergebnis } | null>(null);
  const [ausgefallen, setAusgefallen] = useState(false);
  const vorschau = useServerFn(previewDocumentBooking);
  // Als Text, damit nur eine echte Änderung neu rechnen lässt
  const eingabe = JSON.stringify(documentInput(f, f, f));
  const lauf = useRef(0);
  const id = data.document.id;
  // Der Server bekommt nur Positionen und gerundete Beträge. Diese beiden Gründe kennt nur das Formular.
  const formularFehler = f.rundungsfehler?.size
    ? RUNDUNG_MINDESTNUTZUNG
    : saetzeOhnePosition(f, Boolean(f.reverseCharge))
        .map((satz) => ohnePositionFehler(satz, f.steuerLautBeleg[satz]))
        .find((fehler) => fehler !== null);

  useEffect(() => {
    if (!offen || formularFehler) return;
    const nummer = ++lauf.current;
    const warten = setTimeout(() => {
      vorschau({ data: { id, document: JSON.parse(eingabe) } })
        .then((ergebnis) => {
          // Eine spätere Eingabe hat schon neu gefragt oder der Abschnitt ist zu: deren Antwort gilt bzw. keine
          if (nummer !== lauf.current) return;
          setStand({ fuer: eingabe, ergebnis });
          setAusgefallen(false);
        })
        .catch(() => {
          if (nummer === lauf.current) setAusgefallen(true);
        });
    }, NACH_EINGABE_MS);
    return () => {
      clearTimeout(warten);
      // Eine Antwort, die nach einer neuen Eingabe oder nach dem Zuklappen kommt, schreibt nichts mehr
      lauf.current++;
    };
  }, [offen, formularFehler, eingabe, id, vorschau]);

  const veraltet = !formularFehler && stand !== null && stand.fuer !== eingabe;
  const ergebnis = stand?.ergebnis ?? null;
  return (
    <EinklappAbschnitt id="so-wird-gebucht" titel="So wird gebucht" offen={offen} onOffen={setOffen} ebene={2}>
      <div className="so-wird-gebucht-inhalt" aria-busy={veraltet || undefined}>
        {formularFehler ? (
          <p>{formularFehler}</p>
        ) : ausgefallen ? (
          <p className="muted">Die Vorschau lässt sich gerade nicht rechnen. Speichern und Buchen gehen trotzdem.</p>
        ) : ergebnis === null ? (
          <p className="muted">Wird gerechnet …</p>
        ) : "problem" in ergebnis ? (
          <p className={veraltet ? "veraltet" : undefined}>{ergebnis.problem}</p>
        ) : (
          <div className={veraltet ? "stack veraltet" : "stack"}>
            {ergebnis.buchungen.map((b) => (
              <Buchungszeilen key={`${b.art}-${b.datum}`} buchung={b} mitTitel={ergebnis.buchungen.length > 1} />
            ))}
            {ergebnis.hinweis && <p className="small muted">{ergebnis.hinweis}</p>}
          </div>
        )}
      </div>
      {/* Kurz angesagt, nicht jede Zelle der Tabelle: nur wenn sich Grund oder Zahl der Zeilen ändert (WCAG 4.1.3) */}
      <span className="visually-hidden" role="status">
        {offen ? ansage(formularFehler, ausgefallen, ergebnis) : ""}
      </span>
    </EinklappAbschnitt>
  );
}

function ansage(formularFehler: string | undefined, ausgefallen: boolean, ergebnis: Ergebnis | null): string {
  if (formularFehler) return formularFehler;
  if (ausgefallen || ergebnis === null) return "";
  if ("problem" in ergebnis) return ergebnis.problem;
  const zeilen = ergebnis.buchungen.reduce((n, b) => n + b.zeilen.length, 0);
  return `${ergebnis.kontenrahmen}, ${zeilen} ${zeilen === 1 ? "Zeile" : "Zeilen"}`;
}

const TITEL: Record<Buchung["art"], string> = { beleg: "Beleg", zahlung: "Zahlung" };

function Buchungszeilen({ buchung, mitTitel }: { buchung: Buchung; mitTitel: boolean }) {
  const { zeilen } = buchung;
  const summe = (seite: "debit" | "credit"): Cents => zeilen.reduce((s, z) => s + z[seite], 0);
  const betrag = (cents: Cents) => (cents === 0 ? "" : formatEuro(cents));
  const titelId = `so-wird-gebucht-${buchung.art}`;
  return (
    <div>
      {mitTitel && (
        <h3 id={titelId} className="buchungszeilen-titel">
          {TITEL[buchung.art]} am {formatDate(buchung.datum)}
        </h3>
      )}
      <ScrollTable className="buchungszeilen" aria-labelledby={mitTitel ? titelId : "so-wird-gebucht"}>
        <thead>
          <tr>
            <th scope="col">Konto</th>
            <th scope="col">Bezeichnung</th>
            <th scope="col" className="num">
              Soll
            </th>
            <th scope="col" className="num">
              Haben
            </th>
          </tr>
        </thead>
        <tbody>
          {zeilen.map((z, i) => (
            <tr key={`${z.account}-${i}`}>
              <td>{z.account}</td>
              <td>{z.name}</td>
              <td className="num">{betrag(z.debit)}</td>
              <td className="num">{betrag(z.credit)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={2}>
              Summe
            </th>
            <td className="num">{formatEuro(summe("debit"))}</td>
            <td className="num">{formatEuro(summe("credit"))}</td>
          </tr>
        </tfoot>
      </ScrollTable>
    </div>
  );
}

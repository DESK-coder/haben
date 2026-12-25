import { formatEuro } from "@haben/core";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState } from "react";
import { VorgangLink } from "../../../components/Ledger.tsx";
import { formatDate } from "../../../lib/format.ts";
import { getBelegUmsaetze } from "../../../server/functions/beleg-umsaetze.ts";
import type { Detail } from "./-beleg-vorschau.tsx";
import { type Umsaetze, type UmsatzAmBeleg, umsatzText } from "./-beleg-umsatz.ts";
import type { DocumentFormState } from "./-beleg-zustand.ts";

/*
 * Passende Bankumsätze unter „Bezahlung“, bevor der Beleg gebucht ist (#3876): Wurde vom Geschäftskonto bezahlt, und stimmt
 * das Datum? Über das Geschäftskonto bezahlt, geht „Buchen und zuordnen“ in einem Schritt; sonst ist es nur ein Hinweis.
 */

type Treffer = Umsaetze["treffer"][number];
type Eingaben = Parameters<typeof getBelegUmsaetze>[0]["data"];

export function BelegUmsaetze({
  f,
  data,
  onZuordnen,
}: {
  f: DocumentFormState;
  data: Detail;
  /** Öffnet die Rückfrage zum Buchen mit diesem Umsatz */
  onZuordnen?: ((umsatz: UmsatzAmBeleg) => void) | undefined;
}) {
  const { stand, veraltet } = useUmsaetze(umsatzEingaben(f, data));
  // Am ungebuchten Beleg sind die Felder nur für die Steuerberatung schreibgeschützt; die Bank sieht sie nicht
  const rolle = f.readOnly ? "steuerberatung" : "inhaber";
  const uebernehmen = (datum: string) => {
    f.touch(f.setDocumentDate)(datum);
    // Der Knopf verschwindet mit der Frage; weiter geht es im geänderten Feld
    document.querySelector<HTMLElement>('input[data-fund="documentDate"]')?.focus();
  };
  return (
    // Die Live-Region steht immer da: Sie sagt nur an, was sich danach in ihr ändert
    <div className={veraltet ? "beleg-umsaetze veraltet" : "beleg-umsaetze"} aria-live="polite" aria-busy={veraltet || undefined}>
      {stand && stand.umsaetze.treffer.length > 0 && (
        <UmsatzHinweis
          umsaetze={stand.umsaetze}
          payment={stand.eingaben.payment}
          documentDate={stand.eingaben.documentDate}
          rolle={rolle}
          gesperrt={veraltet}
          onUebernehmen={f.fieldsDisabled ? undefined : uebernehmen}
          // Beim Buchen bleibt der Knopf stehen (das fieldset sperrt ihn), damit nach einem Fehler der Fokus zu ihm zurückfindet
          onZuordnen={f.readOnly || f.running ? undefined : onZuordnen}
          gbr={data.gbrPartners !== null}
        />
      )}
    </div>
  );
}

/** Was der Server zum Suchen braucht; null, wenn es am Beleg nichts zu suchen gibt oder eine Angabe fehlt */
export function umsatzEingaben(f: DocumentFormState, data: Detail): Eingaben | null {
  const { belegBetrag, documentDate } = f;
  // Fremdwährung kommt mit Kursdifferenz an, abgelegte und in Vorlagen übernommene Belege werden nie bezahlt
  if (data.document.status !== "neu" || data.zustand === "abgelegt" || data.zustand === "in_vorlage" || f.running || f.foreign) return null;
  if (!belegBetrag || !documentDate) return null;
  return {
    id: data.document.id,
    supplierName: f.supplierName,
    supplierContactId: f.supplierContactId,
    invoiceNumber: f.invoiceNumber,
    documentDate,
    dueDate: f.dueDate || null,
    gross: belegBetrag,
    payment: f.payment,
  };
}

/** Die Umsätze mit den Eingaben, für die sie gelten */
interface Stand {
  schluessel: string;
  eingaben: Eingaben;
  umsaetze: Umsaetze;
}

/**
 * Fragt beim Öffnen sofort, danach kurz nach der letzten Eingabe; ein Fehler blendet den Hinweis nur aus. Bis zur Antwort bleibt
 * der vorige Stand als `veraltet` stehen, sonst spränge das Formular beim Tippen
 */
function useUmsaetze(eingaben: Eingaben | null): { stand: Stand | null; veraltet: boolean } {
  const laden = useServerFn(getBelegUmsaetze);
  const [stand, setStand] = useState<Stand | null>(null);
  const schluessel = eingaben && JSON.stringify(eingaben);
  const gefragt = useRef(false);
  useEffect(() => {
    if (!schluessel) return;
    const wartezeit = gefragt.current ? 400 : 0;
    // let: ob diese Anfrage noch die letzte ist, wenn die Antwort kommt
    let gilt = true;
    const gefragte = JSON.parse(schluessel) as Eingaben;
    const setze = (umsaetze: Umsaetze) => gilt && setStand({ schluessel, eingaben: gefragte, umsaetze });
    const warten = setTimeout(() => {
      gefragt.current = true;
      laden({ data: gefragte })
        .then(setze)
        .catch(() => setze({ treffer: [], belegdatum: null }));
    }, wartezeit);
    return () => {
      gilt = false;
      clearTimeout(warten);
    };
  }, [laden, schluessel]);
  if (!schluessel || !stand) return { stand: null, veraltet: false };
  return { stand, veraltet: stand.schluessel !== schluessel };
}

export function UmsatzHinweis({
  umsaetze: { treffer, belegdatum },
  payment,
  documentDate,
  rolle,
  gesperrt = false,
  onUebernehmen,
  onZuordnen,
  gbr = false,
}: {
  umsaetze: Umsaetze;
  payment: DocumentFormState["payment"];
  documentDate: string;
  rolle: string;
  /** Solange neu gesucht wird, gilt die Frage nach dem Jahr womöglich nicht mehr */
  gesperrt?: boolean;
  onUebernehmen?: ((datum: string) => void) | undefined;
  onZuordnen?: ((umsatz: UmsatzAmBeleg) => void) | undefined;
  gbr?: boolean;
}) {
  const einer = treffer.length === 1;
  return (
    <>
      <p className="beleg-umsaetze-titel">
        {payment === "bank"
          ? einer
            ? "Passender Bankumsatz"
            : "Passende Bankumsätze"
          : `Auf dem Geschäftskonto gibt es dazu ${einer ? "einen Umsatz" : "mehrere Umsätze"}. Stimmt die Bezahlung?`}
      </p>
      <ul>
        {treffer.map((t) => (
          <li key={t.umsatz.id}>
            <VorgangLink vorgang={{ to: "/bank", umsatz: t.umsatz.id }} rolle={rolle}>
              {formatDate(t.umsatz.bookingDate)}
              {t.umsatz.counterpartyName && `, ${t.umsatz.counterpartyName}`}
            </VorgangLink>{" "}
            <span className="beleg-umsaetze-betrag">{formatEuro(t.umsatz.amount)}</span>
            <span className="field-hint">
              {t.umsatz.konto} · {abstandText(t.tage)} · {gruendeText(t)}
            </span>
            {/* Vom privaten Konto braucht die Zuordnung in der GbR einen eigenen Gesellschafter; den fragt der Bankabgleich */}
            {onZuordnen && payment === "bank" && !(gbr && t.umsatz.privat) && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={gesperrt}
                aria-label={`Buchen und zuordnen: ${umsatzText(t.umsatz)}`}
                onClick={() => onZuordnen(t.umsatz)}
              >
                Buchen und zuordnen
              </button>
            )}
          </li>
        ))}
      </ul>
      {belegdatum && (
        <p className="beleg-umsaetze-frage">
          Umsatz vom {formatDate(treffer[0]!.umsatz.bookingDate)}. Ist das Belegdatum der {formatDate(belegdatum)} statt {formatDate(documentDate)}?
          {onUebernehmen && (
            <>
              {" "}
              <button type="button" className="link-button" disabled={gesperrt} onClick={() => onUebernehmen(belegdatum)}>
                übernehmen
              </button>
            </>
          )}
        </p>
      )}
    </>
  );
}

export function abstandText(tage: number): string {
  if (tage === 0) return "am Belegdatum";
  const anzahl = Math.abs(tage);
  return `${anzahl.toLocaleString("de-DE")} ${anzahl === 1 ? "Tag" : "Tage"} ${tage > 0 ? "nach" : "vor"} dem Belegdatum`;
}

const gruendeText = ({ nurBetrag, gruende }: Treffer) => (nurBetrag ? "nur der Betrag passt, das kann Zufall sein" : gruende.join(", "));

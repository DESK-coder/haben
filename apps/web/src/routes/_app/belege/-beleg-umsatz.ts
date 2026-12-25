import { useState } from "react";
import { formatDate } from "../../../lib/format.ts";
import type { getBelegUmsaetze } from "../../../server/functions/beleg-umsaetze.ts";

// „Buchen und zuordnen“ am Beleg (#3876): der gewählte Bankumsatz und die Rückfrage dazu

export type Umsaetze = Awaited<ReturnType<typeof getBelegUmsaetze>>;
export type UmsatzAmBeleg = Umsaetze["treffer"][number]["umsatz"];

/** Der Umsatz in einer Zeile, für die Rückfrage und den Namen des Knopfs */
export const umsatzText = ({ bookingDate, counterpartyName, konto }: UmsatzAmBeleg): string =>
  [formatDate(bookingDate), counterpartyName, konto].filter(Boolean).join(", ");

/** Rückfrage „Beleg buchen?“; der Bankumsatz gilt nur, solange sie offen ist, und nur, wenn der Klick an ihm sie geöffnet hat */
export function useBuchenRueckfrage(pruefen: () => boolean) {
  const [confirming, setConfirming] = useState(false);
  const [umsatz, setUmsatz] = useState<UmsatzAmBeleg | null>(null);
  const oeffnen = (offen: boolean, zu: UmsatzAmBeleg | null = null) => {
    setUmsatz(zu);
    setConfirming(offen);
  };
  return {
    confirming,
    setConfirming: (offen: boolean) => oeffnen(offen),
    umsatz,
    /** Fehlt am Beleg etwas, springt der Fokus dorthin statt in die Rückfrage */
    mitUmsatzBuchen: (zu: UmsatzAmBeleg) => {
      if (pruefen()) oeffnen(true, zu);
    },
  };
}

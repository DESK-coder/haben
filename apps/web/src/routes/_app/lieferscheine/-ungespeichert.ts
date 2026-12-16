import { useEffect, useRef, useState } from "react";

/**
 * Ungespeicherte Änderungen: Die Eingaben weichen vom zuletzt gespeicherten Stand ab, verglichen über ihren Text, damit ein
 * neues Objekt je Render nicht zählt. Nach dem Speichern ist „Entwurf speichern“ wieder gesperrt und kann den Fokus nicht
 * zurücknehmen (`useFokusNachSperre`); er geht dann an den Titel, wie nach dem Festschreiben, statt ins Leere.
 * `useFokusNachSperre(busy)` steht davor, damit es zuerst greift.
 */
export function useUnsaved(inputs: unknown, busy: boolean) {
  const current = JSON.stringify(inputs);
  const [saved, setSaved] = useState(current);
  const title = useRef<HTMLHeadingElement>(null);
  const justSaved = useRef(false);
  useEffect(() => {
    if (busy || !justSaved.current) return;
    justSaved.current = false;
    if (document.activeElement === null || document.activeElement === document.body) title.current?.focus();
  }, [busy]);
  return {
    changed: current !== saved,
    title,
    /** Der Stand beim Aufruf von Speichern gilt als gespeichert */
    markSaved: () => setSaved(current),
    focusTitleAfterSave: () => {
      justSaved.current = true;
    },
  };
}

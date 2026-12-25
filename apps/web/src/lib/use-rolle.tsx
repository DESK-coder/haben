import { Link } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext } from "react";

/**
 * Ob die Sitzung die Rolle „Angebote und Rechnungen“ hat (#607); `_app.tsx` setzt es, der Server prüft die Rechte unabhängig
 * davon. Ein eigener Kontext statt des Routers, damit Komponenten auch ohne ihn darstellbar bleiben.
 */
export const VertriebContext = createContext(false);
export const useVertrieb = () => useContext(VertriebContext);

/** Link auf eine Rechnung. Festgeschriebene sieht „vertrieb“ nicht, dann steht nur der Text da. */
export function RechnungLink({ id, entwurf, children }: { id: string; entwurf: boolean; children: ReactNode }) {
  if (useVertrieb() && !entwurf) return <>{children}</>;
  return (
    <Link to="/rechnungen/$id" params={{ id }}>
      {children}
    </Link>
  );
}

/** Für Wege, die „vertrieb“ nur auf „Angebote“ zurückwerfen, etwa in die Einstellungen */
export function NurFuerAndere({ children }: { children: ReactNode }) {
  return useVertrieb() ? null : children;
}

import { prozentText } from "@haben/core";
import { PRIVATANTEIL_FEHLER, anteilVorgabe, betrieblicherTeil } from "../lib/anteil.ts";
import { Field } from "./Field.tsx";
import { EinklappAbschnitt } from "./firma/EinklappAbschnitt.tsx";

/*
 * Vorgaben für den Privatanteil je Belegkategorie in den Firmendaten, nur im Einzelunternehmen (#1221). Gelesen wie der
 * Privatanteil am Beleg über anteilVorgabe; was das Feld nicht lesen kann, steht als Fehler am Feld, statt still zu
 * verschwinden.
 */

const KATEGORIEN = { telefon: "Telefon", internet: "Internet" } as const;
type Kategorie = keyof typeof KATEGORIEN;
export type PrivatanteilTexte = Record<Kategorie, string>;
type Feld = `privateShare-${Kategorie}`;

const KEYS = Object.keys(KATEGORIEN) as Kategorie[];

/** Gespeicherte Vorgaben als Text für die Felder; ohne Vorgabe leer */
export function privatanteilTexte(shares: Partial<Record<string, number>>): PrivatanteilTexte {
  return { telefon: shares.telefon ? prozentText(shares.telefon) : "", internet: shares.internet ? prozentText(shares.internet) : "" };
}

/** Fehler je Feld für useSubmitCheck; in einer Kapitalgesellschaft fehlt der Abschnitt und damit jeder Fehler */
export function privatanteilFehler(texte: PrivatanteilTexte, gesellschaft: boolean): Record<Feld, string | null> {
  const fehler = (key: Kategorie) => (!gesellschaft && anteilVorgabe(texte[key]) === null ? PRIVATANTEIL_FEHLER : null);
  return { "privateShare-telefon": fehler("telefon"), "privateShare-internet": fehler("internet") };
}

/** Vorgaben zum Speichern: nur Kategorien mit einem Anteil über 0; in einer Kapitalgesellschaft keine */
export function privatanteilWerte(texte: PrivatanteilTexte, gesellschaft: boolean): Partial<Record<Kategorie, number>> {
  if (gesellschaft) return {};
  return Object.fromEntries(KEYS.map((key) => [key, anteilVorgabe(texte[key]) ?? 0] as const).filter(([, value]) => value > 0));
}

/** Gesetzte Vorgaben für die Überschrift: „Telefon 20 % · Internet 50 %“; ohne Vorgabe „keine Vorgabe“ */
export function privatanteilKurz(texte: PrivatanteilTexte): string {
  const werte = privatanteilWerte(texte, false);
  return (
    KEYS.filter((key) => werte[key])
      .map((key) => `${KATEGORIEN[key]} ${prozentText(werte[key]!)} %`)
      .join(" · ") || "keine Vorgabe"
  );
}

export function PrivatanteilVorgaben({
  texte,
  abzug,
  onChange,
  error,
  offen,
  onOffen,
}: {
  texte: PrivatanteilTexte;
  /** Neue Belege haben nach den gespeicherten Firmendaten Vorsteuerabzug (nicht Kleinunternehmer, nicht ohne Abzug) */
  abzug: boolean;
  onChange: (texte: PrivatanteilTexte) => void;
  error: (name: Feld) => string | undefined;
  offen: boolean;
  onOffen: (offen: boolean) => void;
}) {
  return (
    <EinklappAbschnitt id="company-private" titel="Privatanteile" kurz={privatanteilKurz(texte)} offen={offen} onOffen={onOffen}>
      <div className="form-row cols-2">
        {KEYS.map((key) => (
          <Field key={key} label={`Privatanteil ${KATEGORIEN[key]} in %`} describedBy="private-share-hint" error={error(`privateShare-${key}`)}>
            {(control) => (
              <input
                {...control}
                name={`privateShare-${key}`}
                inputMode="decimal"
                autoComplete="off"
                value={texte[key]}
                onChange={(event) => onChange({ ...texte, [key]: event.target.value })}
                placeholder="0"
              />
            )}
          </Field>
        ))}
      </div>
      <p id="private-share-hint" className="field-hint">
        Vorgabe für neue Belege dieser Kategorien: Nur der betriebliche Teil wird {betrieblicherTeil(abzug)}, der private Teil ist eine Entnahme. Am einzelnen
        Beleg lässt sich der Anteil ändern.
      </p>
    </EinklappAbschnitt>
  );
}

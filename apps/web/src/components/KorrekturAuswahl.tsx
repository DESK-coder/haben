import { discountedLineAmount, discountFromColumns, formatCurrency, formatQuantityWithUnit, formatRate, type PriceMode } from "@haben/core";
import { useState } from "react";
import type { InvoiceLine } from "../server/modules/rechnungen/index.ts";
import { FormDialog } from "./FormDialog.tsx";

export type KorrekturPosition = Pick<
  InvoiceLine,
  "id" | "description" | "quantity" | "unit" | "unitPrice" | "taxRate" | "discountAmount" | "discountPercent"
> & { nummer: string };

function Positionsangabe({ zeile, waehrung }: { zeile: KorrekturPosition; waehrung: string }) {
  const discount = discountFromColumns(zeile.discountPercent, zeile.discountAmount);
  const betrag = discountedLineAmount({ ...zeile, discount });
  return (
    <>
      <span className="korrektur-bezeichnung">
        {zeile.nummer}. {zeile.description}
        <span className="small muted">
          {formatQuantityWithUnit(zeile.quantity, zeile.unit)} · {formatRate(zeile.taxRate)}
        </span>
      </span>
      <span className="num">{formatCurrency(betrag, waehrung)}</span>
    </>
  );
}

/** Die Auswahl gilt für genau einen Entwurf. Beim Schließen wird sie verworfen. */
export function KorrekturAuswahl({
  positionen,
  waehrung,
  preise,
  schliessen,
  uebernehmen,
}: {
  positionen: KorrekturPosition[];
  waehrung: string;
  preise: PriceMode;
  schliessen: () => void;
  uebernehmen: (ids: string[]) => void;
}) {
  const [ids, setIds] = useState<string[]>([]);
  const alle = positionen.length === ids.length;
  return (
    <FormDialog open title="Positionen auswählen" onClose={schliessen}>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (ids.length > 0) uebernehmen(ids);
        }}
      >
        <p className="field-hint">Wähle die Leistungen für die Korrektur aus. Menge und Preis kannst du im Entwurf ändern.</p>
        <div className="korrektur-auswahl-kopf">
          <button type="button" className="btn btn-ghost" onClick={() => setIds(alle ? [] : positionen.map((p) => p.id))}>
            {alle ? "Auswahl aufheben" : "Alle auswählen"}
          </button>
          <span className="small muted">Betrag {preise} vor Gesamtrabatt</span>
        </div>
        <fieldset className="korrektur-auswahl">
          <legend className="visually-hidden">Leistungen</legend>
          {positionen.map((zeile) => (
            <label key={zeile.id} className="checkbox">
              <input
                type="checkbox"
                checked={ids.includes(zeile.id)}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setIds((alt) => (checked ? [...alt, zeile.id] : alt.filter((id) => id !== zeile.id)));
                }}
              />
              <Positionsangabe zeile={zeile} waehrung={waehrung} />
            </label>
          ))}
        </fieldset>
        <div className="actions">
          <span className="small muted" role="status">
            {ids.length} von {positionen.length} ausgewählt
          </span>
          <button type="button" className="btn" onClick={schliessen}>
            Abbrechen
          </button>
          <button type="submit" className="btn btn-primary" disabled={ids.length === 0}>
            Entwurf anlegen
          </button>
        </div>
      </form>
    </FormDialog>
  );
}

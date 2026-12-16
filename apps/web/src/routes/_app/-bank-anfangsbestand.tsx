import { amountError, formatDecimal, parseEuro } from "@haben/core";
import { useState } from "react";
import { DatumFeld } from "../../components/DatumFeld.tsx";
import { Field } from "../../components/Field.tsx";
import { useHeute } from "../../lib/heute.ts";
import type { Data } from "./-bank-daten.ts";

/*
 * Anfangsbestand im Dialog „Name und Zweck“, wo kein Auszug den Kontostand nennt: beim Zahlungsdienstleister (#2503) und
 * beim Bankkonto ohne Salden im Auszug (#2735). Der Stand am Ende des Stichtags; Haben zählt die Umsätze danach dazu.
 */

type Konto = Data["accounts"][number];

/**
 * Vorgefüllt mit dem gespeicherten Stand, sonst mit dem Tag vor dem ersten Umsatz: Bis dahin ändert sich der Stand
 * nicht, also passt jeder Tag zwischen „Abruf ab“ und dem ersten Umsatz.
 */
export function useAnfangsbestand(konto: Konto) {
  const bisher = konto.providerOpening;
  const [betrag, setBetrag] = useState(bisher ? formatDecimal(bisher.betrag) : "");
  const [stichtag, setStichtag] = useState(bisher?.stichtag ?? konto.stichtagVorschlag ?? "");
  const heute = useHeute();
  const leer = betrag.trim() === "";
  const cents = leer ? null : parseEuro(betrag);
  const fehler = {
    anfangsbestand: !leer && cents === null ? amountError("den Stand am Stichtag", 12000, { optional: true }) : null,
    stichtag: leer ? null : stichtag === "" ? "Wähl den Tag, zu dessen Ende der Stand gilt." : stichtag > heute ? "Der Stichtag liegt in der Zukunft." : null,
  };
  return {
    betrag,
    setBetrag,
    stichtag,
    setStichtag,
    heute,
    fehler,
    /** Was mit „Speichern“ zum Server geht; leer lässt den Anfangsbestand, wie er ist */
    wert: cents === null ? undefined : { stichtag, betrag: cents },
  };
}

export function AnfangsbestandFelder({
  a,
  dienstleister,
  error,
}: {
  a: ReturnType<typeof useAnfangsbestand>;
  dienstleister: boolean;
  error: (key: "anfangsbestand" | "stichtag") => string | undefined;
}) {
  return (
    <>
      <div className="form-row cols-2">
        <Field label="Anfangsbestand" error={error("anfangsbestand")} describedBy="anfangsbestand-hinweis">
          {(control) => (
            <input {...control} className="amount" inputMode="decimal" placeholder="0,00" value={a.betrag} onChange={(e) => a.setBetrag(e.target.value)} />
          )}
        </Field>
        <Field label="Stichtag" error={error("stichtag")} describedBy="anfangsbestand-hinweis">
          {(control) => <DatumFeld {...control} max={a.heute} value={a.stichtag} onChange={a.setStichtag} />}
        </Field>
      </div>
      <span className="small muted" id="anfangsbestand-hinweis">
        {dienstleister
          ? "Stand beim Anbieter am Ende des Stichtags, etwa aus dessen Kontoauszug. Der Saldo ist dieser Stand plus die Umsätze danach; ohne ihn ist er nur die Summe der Umsätze. Haben bucht nichts."
          : "Kontostand bei der Bank am Ende des Stichtags, etwa aus dem Kontoauszug. Der Saldo ist dieser Stand plus die Umsätze danach. Trag den Stand nicht zusätzlich als Umsatz ein; Haben bucht nichts."}
      </span>
    </>
  );
}

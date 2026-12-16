import { einzigeKontierung, PRIVATENTNAHME, positionenAusSaetzen, taxOf, type ExpenseCategory, type Prozent } from "@haben/core";
import type { DocumentInput } from "./beleg-schema.ts";

/*
 * Nur für Tests: ein Beleg mit einer Kontierung für alle Sätze, als Positionen, wie das Formular sie schickt (#1975).
 * Die Eingabe nimmt Kategorie, eigenes Konto und Privatanteil am ganzen Beleg nicht an; viele Tests brauchen aber nur
 * „ein Beleg über Software“ und schreiben ihn so kurz. Je Satz eine Position der Kategorie, ein Privatanteil wird je
 * Satz eine Entnahme mit dem privaten Teil vom Brutto (positionenAusSaetzen), in Euro mit ihrer Steuer.
 */

export interface Kontierung {
  category?: ExpenseCategory | null;
  ownAccountId?: string | null;
  kost1Id?: string | null;
  kost2Id?: string | null;
  privateShare?: Prozent;
}

/** Eine Eingabe mit Kontierung am ganzen Beleg, wie mitKontierung sie nimmt */
export type KontierteEingabe = Omit<DocumentInput, "positions" | "splits" | keyof Kontierung> & Kontierung & { positions?: DocumentInput["positions"] };

/** Die Eingabe mit den Positionen der Kontierung; schon gesetzte `positions` bleiben, wie sie sind */
export function mitKontierung(input: KontierteEingabe): DocumentInput {
  const { category = null, ownAccountId = null, kost1Id = null, kost2Id = null, privateShare = 0, ...beleg } = input;
  if (beleg.positions && beleg.positions.length > 0) return beleg;
  const fremd = (beleg.currency ?? "EUR").toUpperCase() !== "EUR";
  // 100 % privat ist eine Privatentnahme, ohne eigenes Konto und Kostenstelle (wie positionenAusBeleg)
  const ganzPrivat = privateShare === 100;
  // Bei § 13b und Erwerb rechnet Haben die Steuer selbst aus dem Netto (euroAmounts); die Entnahme bekommt ihren Teil
  // davon vom Brutto, wie früher die Kopf-Eingabe
  const steuer = (a: (typeof beleg.amounts)[number]) => (beleg.reverseCharge && !fremd ? taxOf(a.net, a.taxRate) : a.tax);
  const saetze = [...beleg.amounts]
    .sort((a, b) => b.taxRate - a.taxRate)
    .map((a) => ({ ...a, tax: steuer(a), originalNet: fremd ? (a.originalNet ?? 0) : null, originalTax: a.originalTax ?? null }));
  const zeilen = positionenAusSaetzen(ganzPrivat ? PRIVATENTNAHME : category, ganzPrivat ? 0 : privateShare, saetze);
  const positions = zeilen.map((zeile) => {
    const entnahme = zeile.category === PRIVATENTNAHME;
    return {
      category: zeile.category,
      taxRate: zeile.taxRate,
      net: fremd ? (zeile.originalNet ?? 0) : zeile.net,
      ...(entnahme && !fremd ? { tax: zeile.tax } : {}),
      ...(entnahme ? {} : { ownAccountId, kost1Id, kost2Id }),
      parentId: zeile.parentId ?? null,
    };
  });
  return { ...beleg, positions };
}

/**
 * Der geladene Beleg mit Kategorie, eigenem Konto und Kostenstellen seiner einen betrieblichen Kontierung (einzigeKontierung),
 * sonst null: so, wie Tests einen Beleg mit einer Kontierung prüfen. Entnahmen zählen nicht mit.
 */
export function alsBeleg<D, P extends { category: string | null; ownAccountId: string | null; kost1Id?: string | null; kost2Id?: string | null }>(geladen: {
  document: D;
  positionen: readonly P[];
}): Omit<D, "category" | "ownAccountId"> & { category: string | null; ownAccountId: string | null; kost1Id: string | null; kost2Id: string | null } {
  const eine = einzigeKontierung(geladen.positionen, (p) => [p.category, p.ownAccountId, p.kost1Id ?? null, p.kost2Id ?? null].join("|"));
  return {
    ...geladen.document,
    category: eine?.category ?? null,
    ownAccountId: eine?.ownAccountId ?? null,
    kost1Id: eine?.kost1Id ?? null,
    kost2Id: eine?.kost2Id ?? null,
  };
}

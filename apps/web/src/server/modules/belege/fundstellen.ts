import { betraegeAusPositionen } from "@haben/core";
import { type Fundstellen, fundstellenSuchen, gesuchteWerte } from "../../../lib/fundstellen.ts";
import { belegSeitenAngaben, belegSeitentext } from "./belegseiten.ts";
import { getDocument } from "./documents.ts";
import { lautBelegGelesen } from "./laut-beleg.ts";
import { hatGespeichertePositionen } from "./positionen.ts";

/** Fundstellen der Werte eines Belegs in seinem PDF (#2028), lib/fundstellen.ts */

/** Rechnungen stehen vorn; so viele Seiten durchsucht Haben höchstens */
const SEITEN_FUER_FUNDSTELLEN = 10;

/** Null: kein PDF, nicht lesbar oder kein Beleg mit dieser ID. Die Rechte prüft, wer hier aufruft */
export async function belegFundstellen(nutzer: string, id: string): Promise<Fundstellen | null | "ausgelastet"> {
  const angaben = await belegSeitenAngaben(nutzer, id);
  if (!angaben?.ok) return angaben?.grund === "ausgelastet" ? "ausgelastet" : null;
  const beleg = await getDocument(id);
  if (!beleg) return null;
  const { document: doc, amounts, positionen } = beleg;
  // Beträge wie auf dem Beleg: bei Fremdwährung in ihr; das Netto einer Position, ihre Steuer gibt es dort nur je Satz
  const fremd = doc.currency !== "EUR";
  const nurNetto = fremd || Boolean(doc.reverseCharge);
  // Bei einer Abrechnung über einen Zeitraum tragen die Betragszeilen die Differenz (#3005); die Steuer in der
  // Summentabelle gehört zu den Kostenpositionen und wird wie im Formular aus deren Netto je Satz gerechnet. Die Steuer
  // der Differenz steht nirgends auf dem Beleg und machte die richtige USt-Zeile zu „so nicht im Beleg gefunden“.
  // Ein Privatanteil steht als eigene Zeile mit parentId neben dem betrieblichen Rest seiner Ausgangsposition und gehört
  // mit in das Netto des Satzes, so wie das Formular beides zusammenfaltet. Bei Fremdwährung zählt das Netto laut Beleg
  // (originalNet), die Steuer rechnet wie auf dem Beleg aus dem Netto je Satz; Euro nimmt das Netto in Euro. Ohne
  // gespeicherte Positionen trägt der Altbestand die Betragszeilen selbst: Ihre Steuer ist beim Brutto eingegeben aus
  // taxIncluded entstanden und würde aus dem Netto neu gerechnet um einen Cent abweichen.
  const abrechnungsSaetze =
    doc.abrechnung && !doc.reverseCharge
      ? (await hatGespeichertePositionen(id))
        ? betraegeAusPositionen(positionen.map((p) => ({ taxRate: p.taxRate, net: fremd ? (p.originalNet ?? 0) : p.net })))
        : amounts.map((a) => ({ taxRate: a.taxRate, tax: fremd ? a.originalTax : a.tax }))
      : null;
  const seitenzahl = Math.min(angaben.groessen.length, SEITEN_FUER_FUNDSTELLEN);
  const seiten = await Promise.all(Array.from({ length: seitenzahl }, (_, i) => belegSeitentext(nutzer, id, i + 1).catch(() => null)));
  if (!seiten.every((seite) => seite !== "ausgelastet")) return "ausgelastet";
  const gesucht = gesuchteWerte({
    ausgelesen: doc.extractedBy !== null && doc.extractedBy !== "manuell",
    supplierName: doc.supplierName,
    supplierUstId: doc.supplierUstId,
    invoiceNumber: doc.invoiceNumber,
    documentDate: doc.documentDate,
    serviceFrom: doc.serviceFrom,
    serviceTo: doc.serviceTo,
    dueDate: doc.dueDate,
    positionen: positionen.map((p) => ({
      description: p.description,
      // In Fremdwährung und bei Reverse Charge steht auf dem Beleg je Position nur das Netto
      betrag: nurNetto ? (fremd ? (p.originalNet ?? 0) : p.net) : p.net + p.tax,
      netto: fremd ? (p.originalNet ?? 0) : p.net,
      parentId: p.parentId,
    })),
    // Bei § 13b und Erwerb rechnet Haben die Steuer selbst, auf dem Beleg steht sie nicht
    saetze: doc.reverseCharge ? [] : (abrechnungsSaetze ?? amounts.map((a) => ({ taxRate: a.taxRate, tax: fremd ? a.originalTax : a.tax }))),
    gelesen: lautBelegGelesen(doc.extraction),
    gesamt: doc.statedGross ?? (fremd ? null : doc.gross),
  });
  return fundstellenSuchen(gesucht, seiten);
}

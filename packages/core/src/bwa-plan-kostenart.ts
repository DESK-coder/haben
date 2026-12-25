import { euerZeilenKonto, type Form43Anteil } from "./bwa.ts";
import { kostenartOf } from "./bwa-kostenart.ts";
import type { PlanKostenart } from "./bwa-plan.ts";
import type { EuerLineKey } from "./euer.ts";

/*
 * Kostenart eines Betrags der Form 43 für die Vorbelegung des Plans (#1611). Die Form fasst Kostenarten zusammen, der Plan
 * braucht die einzelne: Zinsen und Kursverluste stehen beide unter „Zinsen und sonstige Aufwendungen“.
 */

type FesteZeile = Exclude<EuerLineKey, `ausgabe:${string}` | `pauschale:${string}`>;

/** Zeilen der EÜR ohne eigenes Konto; null für die Umsatzsteuer, die niemand plant */
const FESTE_ZEILEN: Record<FesteZeile, PlanKostenart | null> = {
  einnahmenKleinunternehmer: "erloese",
  einnahmenSteuerpflichtig: "erloese",
  einnahmenSteuerfrei: "erloese",
  anlagenabgang: "neutralErtrag",
  privateKfz: "sonstigeErloese",
  sachentnahmen: "sonstigeErloese",
  kursgewinne: "neutralErtrag",
  sonstigeEinnahmen: "sonstigeErloese",
  sonstigeAusgaben: "sonstigeKosten",
  personal: "personal",
  steuerNebenleistungen: "versicherungen",
  schuldzinsen: "zinsaufwand",
  schuldzinsenAnlage: "zinsaufwand",
  kursverluste: "neutralAufwand",
  afa: "abschreibungen",
  sonderAfa: "abschreibungen",
  gwg: "abschreibungen",
  sammelposten: "abschreibungen",
  restbuchwert: "neutralAufwand",
  vereinnahmteUst: null,
  ustEntnahmen: null,
  erstatteteUst: null,
  vorsteuer: null,
  gezahlteUst: null,
};

/** Kostenart eines Anteils der Form 43; null, wenn der Plan ihn nicht kennt */
export function planKostenartForm43({ zeile, euerZeile, kontenrahmen }: Pick<Form43Anteil, "zeile" | "euerZeile" | "kontenrahmen">): PlanKostenart | null {
  // Auch in einer Erlöszeile kann Umsatzsteuer stecken, etwa die EU-Steuer aus einem Import (form43Anteile)
  if (zeile === "umsatzsteuer") return null;
  if (euerZeile === "nichtAbziehbar") {
    if (zeile === "steuernVersicherungenBeitraege") return "ertragsteuern";
    return ausKonto(kontenrahmen, "ausgabe:bewirtung");
  }
  if (euerZeile in FESTE_ZEILEN) return FESTE_ZEILEN[euerZeile as FesteZeile];
  // Sofort abgeschriebene Hardware steht in der BWA bei den Abschreibungen (form43Zeile)
  return euerZeile === "ausgabe:hardware" ? "abschreibungen" : ausKonto(kontenrahmen, euerZeile);
}

function ausKonto(kontenrahmen: Form43Anteil["kontenrahmen"], euerZeile: EuerLineKey): PlanKostenart {
  const konto = euerZeilenKonto(kontenrahmen, euerZeile);
  const kostenart = konto === null ? null : kostenartOf(kontenrahmen, konto);
  return kostenart === null || kostenart === "bestandsveraenderungen" ? "sonstigeKosten" : kostenart;
}

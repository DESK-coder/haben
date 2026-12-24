import { wirtschaftsjahr } from "@haben/core";
import type { Db, Tx } from "../../db/index.ts";
import type { Company } from "../stammdaten/index.ts";
import type { Asset } from "./assets.ts";
import { activeOpenings, type Eroeffnung } from "./eroeffnung.ts";
import { datumGesperrt } from "./ledger.ts";

/**
 * Welche Wirtschaftsjahre noch eine AfA annehmen. Für einen Aufruf: Jedes Jahr und die Eröffnungen werden nur einmal
 * abgefragt. `gesperrt`: Das Jahr nimmt keine Buchung mehr an (abgeschlossen, vor der Eröffnung beim Wechsel zur Bilanz,
 * in einem früheren Kontenrahmen gebucht).
 */
export function afaSperren(q: Db | Tx, company: Company) {
  const jahre = new Map<number, Promise<boolean>>();
  const geladen: { stapel?: Promise<Eroeffnung[]> } = {};
  const gesperrt = (year: number): Promise<boolean> => {
    const { bis } = wirtschaftsjahr(year, { beginnMonat: company.wirtschaftsjahrBeginn })!;
    const antwort = jahre.get(year) ?? datumGesperrt(q, company, bis).then((grund) => grund !== null);
    jahre.set(year, antwort);
    return antwort;
  };
  const stapel = () => (geladen.stapel ??= activeOpenings(q).then((alle) => alle.filter((o) => o.ausStapel)));
  return {
    gesperrt,
    /** Ob das Jahr schon in einer Eröffnung aus dem DATEV-Stapel steht; dessen Salden enthalten die AfA */
    async imStapel(year: number): Promise<boolean> {
      const { bis } = wirtschaftsjahr(year, { beginnMonat: company.wirtschaftsjahrBeginn })!;
      return (await stapel()).some((o) => o.date > bis);
    },
    /**
     * Ob offene AfA bzw. Privatnutzung der Anlage in diesem Jahr die späteren Jahre aufhält. Ein gesperrtes Jahr tut das
     * nicht; offen angezeigt bleibt es. Steht aber noch die Eröffnungsbuchung der Anlage aus, doch: bookOpening buchte sie
     * sonst auf den gesperrten Tag.
     */
    async haeltAuf(asset: Pick<Asset, "acquisitionDate" | "openingDate" | "openingEntryId" | "openingBookValue">, year: number): Promise<boolean> {
      if (!(await gesperrt(year))) return true;
      if (!asset.openingDate || asset.openingEntryId || !asset.openingBookValue) return false;
      // In der Eröffnung aus dem DATEV-Stapel steht die Anlage schon (stapelOpeningCovering), dann bucht bookOpening nichts
      return !(await stapel()).some((o) => o.date > asset.acquisitionDate);
    },
  };
}

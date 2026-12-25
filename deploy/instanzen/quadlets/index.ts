/** Die Befehle von haben-instanzen.ts für eine Basis mit Quadlets; nur dieser Einstieg wird von außen importiert */
import { abbrechen, type Kontext } from "../kontext.ts";
import { liste } from "../liste.ts";
import { status } from "../status.ts";
import { quadletInstanzen } from "./ablage.ts";
import { ABFRAGE, backupZeit, firmen, sperren } from "./betrieb.ts";
import { exportieren, loeschen } from "./loeschen.ts";
import { entfernen } from "./proxy.ts";

export { betriebsart } from "./ablage.ts";
export { update } from "./betrieb.ts";
export { neu } from "./neu.ts";

export function ohnePortal(): never {
  abbrechen("Das Firmenportal richtet portal nur mit Compose ein. Mit Quadlets gibt es dafür noch keine Vorlage.");
}

export const befehle = (bestaetigt: boolean): Record<string, (k: Kontext, angaben: string[]) => Promise<void>> => ({
  status: (k) => status(k, ABFRAGE),
  liste: async (k) => liste(k, await quadletInstanzen(k.basis)),
  firmen,
  entfernen,
  "backup-zeit": backupZeit,
  sperren: (k, namen) => sperren(k, namen, true),
  entsperren: (k, namen) => sperren(k, namen, false),
  export: exportieren,
  loeschen: (k, namen) => loeschen(k, namen, bestaetigt),
});

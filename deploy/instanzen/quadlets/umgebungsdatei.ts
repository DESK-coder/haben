/**
 * haben.env im Format von podman --env-file: Alles hinter dem ersten = ist der Wert, Anführungszeichen gehören dazu,
 * Kommentare gibt es nur als ganze Zeile. Die .env von Compose liest und schreibt env-datei.ts.
 */
const ZEILE = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

export function rohWerte(text: string): Map<string, string> {
  return new Map(
    text.split(/\r?\n/).flatMap((zeile): [string, string][] => {
      const m = ZEILE.exec(zeile);
      return m?.[1] === undefined ? [] : [[m[1], m[2] ?? ""]];
    }),
  );
}

/** Setzt KEY=Wert wie envSetzen: die letzte aktive Zeile, sonst das erste Beispiel `# KEY=…`, sonst eine neue Zeile */
export function rohSetzen(text: string, key: string, wert: string): string {
  if (/[\r\n]/.test(wert)) throw new Error(`Wert für ${key} darf keinen Zeilenumbruch enthalten.`);
  const zeilen = text.split("\n");
  const aktiv = zeilen.findLastIndex((z) => ZEILE.exec(z)?.[1] === key);
  const index = aktiv >= 0 ? aktiv : zeilen.findIndex((z) => z.startsWith(`# ${key}=`));
  if (index < 0) return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${key}=${wert}\n`;
  return zeilen.with(index, `${key}=${wert}`).join("\n");
}

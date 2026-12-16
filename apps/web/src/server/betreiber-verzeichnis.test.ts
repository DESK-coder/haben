import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { betreiberDatei, ladeBetreiberVerzeichnis } from "./betreiber-verzeichnis.ts";
import { manifest } from "./manifest.ts";

const ordner = () => mkdtempSync(join(tmpdir(), "betreiber-"));
const request = (pfad: string) => new Request(new URL(pfad, "https://buchhaltung.example"));
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><title>Nord</title></svg>';

it("ohne Verzeichnis oder mit leerer ConfigMap bleibt das Manifest von Haben erhalten", async () => {
  for (const pfad of [undefined, "", ordner()]) {
    const { marke, dateien } = ladeBetreiberVerzeichnis(pfad);
    expect(JSON.stringify(marke)).toBe("{}");
    expect(dateien.size).toBe(0);
    const antwort = manifest(marke);
    expect(antwort.headers.get("cache-control")).toBe("no-cache");
    expect(antwort.headers.get("content-type")).toBe("application/manifest+json");
    expect(await antwort.json()).toMatchObject({
      name: "Haben – Buchhaltung",
      short_name: "Haben",
      start_url: "/",
      display: "standalone",
      icons: [{ src: "/icon-192.png" }, { src: "/icon-512.png" }, { src: "/icon-maskable-512.png", purpose: "maskable" }, { src: "/favicon.svg" }],
      share_target: { action: "/api/belege/teilen" },
    });
  }
});

it.each([
  ["betreiber.toml", "[marke", /TOML/],
  ["betreiber.toml", "[marke]\nproduktnam='Nord'", /marke\.produktnam.*unbekannt/],
  ["betreiber.toml", "[unbekannt]", /unbekannt/],
  ["betreiber.toml", "[marke]\nproduktname=42", /marke\.produktname/],
  ["betreiber.toml", "[marke]\nproduktname='  '", /marke\.produktname/],
  ["betreiber.toml", "[darstellung]\ntheme='blau'", /darstellung\.theme.*Ungültige Option.*wald/],
  ["betreiber.toml", "[darstellung]\nmodus='light'", /darstellung\.modus.*Ungültige Option.*hell/],
  ["betreiber.toml", "[darstellung]\nfarbe='wald'", /darstellung\.farbe.*unbekannt/],
  ["betreiber.css", Buffer.alloc(1024 * 1024 + 1), /1 MiB/],
  ["symbol.svg", "<html></html>", /SVG/],
  ["zeichen-auf-hell.svg", "<svg>", /SVG/],
  ["symbol.svg", '<svg xmlns="http://www.w3.org/2000/svg"><g></svg>', /SVG/],
  ["zeichen-auf-dunkel.svg", '<svg xmlns="http://www.w3.org/1999/xhtml"></svg>', /SVG/],
  ["icon-512.png", "keine Grafik", /512/],
  ["schrift.woff2", "wOF2", /WOFF2/],
  ["zeichen-auf-dunkel.svg", Buffer.alloc(1024 * 1024 + 1), /1 MiB/],
] as const)("verweigert den Start bei %s mit Dateiname und Grund (%#)", (name, inhalt, grund) => {
  const pfad = ordner();
  writeFileSync(join(pfad, name), inhalt);
  expect(() => ladeBetreiberVerzeichnis(pfad)).toThrow(new RegExp(`^${name}: .*${grund.source}`));
});

it("akzeptiert ConfigMap-Verweise nach innen, lehnt fremde Ziele und Unterverzeichnisse ab", () => {
  const pfad = ordner();
  mkdirSync(join(pfad, "..version"));
  writeFileSync(join(pfad, "..version", "symbol.svg"), svg);
  symlinkSync("..version/symbol.svg", join(pfad, "symbol.svg"));
  expect(ladeBetreiberVerzeichnis(pfad).marke.symbol).toBeDefined();
  const fremd = join(ordner(), "logo.svg");
  writeFileSync(fremd, svg);
  symlinkSync(fremd, join(pfad, "zeichen-auf-hell.svg"));
  expect(() => ladeBetreiberVerzeichnis(pfad)).toThrow(/zeichen-auf-hell.svg.*außerhalb/);
  const anderer = ordner();
  mkdirSync(join(anderer, "betreiber.toml"));
  expect(() => ladeBetreiberVerzeichnis(anderer)).toThrow(/betreiber.toml.*Datei/);
});

it("liefert bis zum Neustart den alten Stand und gibt eine veraltete Adresse danach nicht wieder frei", async () => {
  const pfad = ordner();
  writeFileSync(join(pfad, "symbol.svg"), svg);
  const alt = ladeBetreiberVerzeichnis(pfad);
  const url = alt.marke.symbol!;
  writeFileSync(join(pfad, "symbol.svg"), svg.replace("Nord", "West"));
  const antwort = betreiberDatei(request(url), "symbol.svg", alt);
  expect(await antwort.text()).toBe(svg);
  expect(antwort.headers.get("content-type")).toBe("image/svg+xml");
  expect(antwort.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(antwort.headers.get("x-content-type-options")).toBe("nosniff");
  expect(antwort.headers.get("content-security-policy")).toMatch(/^sandbox;/);
  const neu = ladeBetreiberVerzeichnis(pfad);
  expect(neu.marke.symbol).not.toBe(url);
  for (const adresse of [url, "/api/betreiber/symbol.svg", `${neu.marke.symbol}&v=alt`]) {
    const fehler = betreiberDatei(request(adresse), "symbol.svg", neu);
    expect(fehler.status).toBe(404);
    expect(fehler.headers.get("cache-control")).toBe("no-store");
  }
  expect(await betreiberDatei(request(neu.marke.symbol!), "symbol.svg", neu).text()).toContain("West");
});

it("veröffentlicht nur Marke und Dateien aus der Liste und bindet die Schrift mit Prüfsumme ein", async () => {
  const pfad = ordner();
  writeFileSync(join(pfad, "betreiber.toml"), "[marke]\nproduktname='Nord & West' # öffentlicher Name");
  writeFileSync(join(pfad, "intern.svg"), svg);
  copyFileSync(new URL("../fonts/letterhead/letterhead-font-a-regular.woff2", import.meta.url), join(pfad, "schrift.woff2"));
  for (const icon of ["icon-512.png", "icon-maskable-512.png"]) copyFileSync(new URL(`../../public/${icon}`, import.meta.url), join(pfad, icon));
  const stand = ladeBetreiberVerzeichnis(pfad);
  expect(stand.marke.produktname).toBe("Nord & West");
  for (const datei of ["betreiber.toml", "intern.svg", "__proto__", "../intern.svg"]) {
    expect(betreiberDatei(request(`/api/betreiber/${datei}`), datei, stand).status).toBe(404);
    expect(stand.dateien.has(datei)).toBe(false);
  }
  const css = await betreiberDatei(request(stand.marke.css!), "betreiber.css", stand).text();
  expect(css).toContain(stand.dateien.get("schrift.woff2")!.adresse);
  expect(css).toContain("--sans:Betreiberschrift");
  expect(await manifest(stand.marke).json()).toMatchObject({
    name: "Nord & West",
    short_name: "Nord & West",
    icons: [{ src: stand.marke.icon }, { src: stand.marke.maskierbar, purpose: "maskable" }],
  });
});

it("erkennt den SVG-Namensraum auch mit Präfix am Wurzelelement", () => {
  const pfad = ordner();
  const symbol = join(pfad, "symbol.svg");
  writeFileSync(symbol, '<bild:svg xmlns:bild="http://www.w3.org/2000/svg"/>');
  expect(ladeBetreiberVerzeichnis(pfad).marke.symbol).toBeDefined();
  writeFileSync(symbol, '<bild:svg xmlns:bild="urn:andere" xmlns="http://www.w3.org/2000/svg"/>');
  expect(() => ladeBetreiberVerzeichnis(pfad)).toThrow(/symbol.svg.*SVG/);
});

it("prüft Namensräume je SVG-Gruppe, auch bei mehreren gleichnamigen Elementen", () => {
  const pfad = ordner();
  const symbol = join(pfad, "symbol.svg");
  const gruppe = '<g xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#kreis"/></g>';
  const bild = (zweite: string) => `<svg xmlns="http://www.w3.org/2000/svg"><defs><circle id="kreis" r="15"/></defs>${gruppe}${zweite}</svg>`;
  writeFileSync(symbol, bild(gruppe));
  expect(ladeBetreiberVerzeichnis(pfad).marke.symbol).toBeDefined();
  writeFileSync(symbol, bild('<g><use xlink:href="#kreis"/></g>'));
  expect(() => ladeBetreiberVerzeichnis(pfad)).toThrow(/symbol.svg.*xlink/);
});

it("verweigert den Start, wenn ein SVG einen nicht deklarierten Namensraum verwendet", () => {
  const pfad = ordner();
  const symbol = join(pfad, "symbol.svg");
  const inhalt = '<defs><circle id="kreis" cx="20" cy="20" r="15"/></defs><use xlink:href="#kreis"/>';
  const bild = (attribute: string) => `<svg xmlns="http://www.w3.org/2000/svg" ${attribute} viewBox="0 0 40 40">${inhalt}</svg>`;
  writeFileSync(symbol, bild('xmlns:xlink="http://www.w3.org/1999/xlink"'));
  expect(ladeBetreiberVerzeichnis(pfad).marke.symbol).toBeDefined();
  writeFileSync(symbol, bild(""));
  expect(() => ladeBetreiberVerzeichnis(pfad)).toThrow(/symbol.svg.*SVG/);
});

it("liefert Betreiber-CSS auch ohne Schrift und ändert die Prüfsumme nach dem Neustart", async () => {
  const pfad = ordner();
  writeFileSync(join(pfad, "betreiber.toml"), "[darstellung]\ntheme='pflaume'\nmodus='hell'");
  const stil = ":root { --finding: red; }";
  writeFileSync(join(pfad, "betreiber.css"), stil);
  const alt = ladeBetreiberVerzeichnis(pfad);
  expect(alt.marke).toMatchObject({ theme: "pflaume", modus: "hell" });
  const url = alt.marke.css!;
  writeFileSync(join(pfad, "betreiber.css"), ":root { --finding: blue; }");
  const antwort = betreiberDatei(request(url), "betreiber.css", alt);
  expect(await antwort.text()).toBe(stil);
  expect(antwort.headers.get("content-type")).toBe("text/css");
  expect(antwort.headers.get("cache-control")).toContain("immutable");
  const neu = ladeBetreiberVerzeichnis(pfad);
  expect(neu.marke.css).not.toBe(url);
  expect(betreiberDatei(request(url), "betreiber.css", neu).status).toBe(404);
  copyFileSync(new URL("../fonts/letterhead/letterhead-font-a-regular.woff2", import.meta.url), join(pfad, "schrift.woff2"));
  const mitSchrift = ladeBetreiberVerzeichnis(pfad);
  expect(mitSchrift.marke.css).not.toBe(neu.marke.css);
  expect(mitSchrift.dateien.get("betreiber.css")?.daten.toString()).toMatch(/^:root .*blue.*\n@font-face/);
});

const portal = `[[links]]
name = "  Portal "
url = "https://portal.example"
position = "before"
open = "same-tab"
`;

function mitLinks(toml: string) {
  const pfad = ordner();
  writeFileSync(join(pfad, "betreiber.toml"), toml);
  return ladeBetreiberVerzeichnis(pfad, "https://buchhaltung.example");
}

it("behält die Darstellung bei Betreiberlinks und trennt öffentliche Angaben von Linkzielen (#3242)", () => {
  const { marke, links } = mitLinks(`[marke]
produktname = "Studio Nord"
[darstellung]
theme = "graphit"
modus = "system"
${portal}`);
  expect(JSON.parse(JSON.stringify(marke))).toEqual({ produktname: "Studio Nord", theme: "graphit", modus: "system" });
  expect(links.map((link) => link.url)).toEqual(["https://portal.example/"]);
});

it("liest Links getrennt von der öffentlichen Marke, in Dateireihenfolge und mit Vorgaben (#3242)", () => {
  expect(ladeBetreiberVerzeichnis().links).toEqual([]);
  const { links, marke } = mitLinks(`${portal}
[[links]]
name = "Hilfe"
url = "https://hilfe.example"
[[links]]
name = "Archiv"
url = "https://archiv.example"
open = "frame"
position = "before"
[[links]]
name = "Konto"
url = "https://konto.example"
position = "after"
open = "new-tab"`);
  expect(links).toEqual([
    { id: "betreiber-1", name: "Portal", url: "https://portal.example/", position: "before", openMode: "same_tab" },
    { id: "betreiber-2", name: "Hilfe", url: "https://hilfe.example/", position: "after", openMode: "new_tab" },
    { id: "betreiber-3", name: "Archiv", url: "https://archiv.example/", position: "before", openMode: "frame" },
    { id: "betreiber-4", name: "Konto", url: "https://konto.example/", position: "after", openMode: "new_tab" },
  ]);
  expect(JSON.stringify(marke)).toBe("{}");
});

it.each([
  ["name", " ", "Name fehlt"],
  ["name", "a".repeat(41), "40 Zeichen"],
  ["url", "ftp://daten.example", "https://"],
  ["url", "https://test:wort@daten.example", "Passwort"],
  ["url", "https://buchhaltung.example:443/a", "andere"],
  ["position", "oben", "before oder after"],
  ["position", "davor", "before oder after"],
  ["open", "fenster", "same-tab, new-tab oder frame"],
  ["open", "same_tab", "same-tab, new-tab oder frame"],
  ["oeffnen", "hier", "unbekannt"],
  ["ziel", "tab", "unbekannt"],
])("nennt bei ungültigem Feld %s am zweiten Link Datei, Eintrag und Grund", (feld, wert, grund) => {
  const zweite = { name: "Hilfe", url: "https://hilfe.example", [feld]: wert };
  const toml =
    portal +
    "[[links]]\n" +
    Object.entries(zweite)
      .map(([k, v]) => `${k} = "${v}"`)
      .join("\n");
  expect(() => mitLinks(toml)).toThrow(new RegExp(`betreiber.toml.*links\\[2\\].${feld}.*${grund}`));
});

it("erklärt auch ein fehlendes Feld am Link auf Deutsch (#3242)", () => {
  expect(() => mitLinks('[[links]]\nname = "Archiv"')).toThrow(/betreiber.toml.*links\[1\].url.*erwartet/i);
});

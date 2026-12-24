import { expect, type Locator, type Page, test } from "@playwright/test";
import { EB_KONTENWAHL_PORT, portFuer } from "./durchlaeufe.ts";
import { axeVerstoesse, bankVerbinden, durchlaufSeite, einrichten, ohneAxeVerstoesse } from "./einrichtung.ts";
import { type EnableBankingAttrappe, enableBankingAttrappe } from "./enablebanking-attrappe.ts";
import { gehe } from "./warten.ts";

/**
 * Konten wählen beim Verbinden über Enable Banking (#2168) in eigener, leerer Datenbank (Projekt „eb-kontenwahl“,
 * e2e/durchlaeufe.ts). Die API samt der Seite der Bank baut enablebanking-attrappe.ts auf EB_KONTENWAHL_PORT nach.
 */

test.describe.configure({ mode: "serial" });

const GIRO = "DE12500105170648489890";
const TAGESGELD = "DE02120300000000202051";
const RUECKLAGE = "DE75512108001245126199";

/** Tag vor heute, nie vor dem 1. Januar: Haben ruft ohne Angabe ab Jahresbeginn ab */
function tag(offset: number): string {
  const heute = new Date();
  const datum = Date.UTC(heute.getFullYear(), heute.getMonth(), heute.getDate() + offset);
  return new Date(Math.max(datum, Date.UTC(heute.getFullYear(), 0, 1))).toISOString().slice(0, 10);
}

/** Freigegeben: drei Euro-Konten mit IBAN und eine Kreditkarte ohne */
const KONTEN = [
  {
    key: "giro",
    iban: GIRO,
    produkt: "Girokonto",
    umsaetze: [{ tag: tag(-3), betrag: "1190.00", name: "Muster GmbH", zweck: "Rechnung RE-2026-0042", ref: "G1" }],
  },
  { key: "tagesgeld", iban: TAGESGELD, bezeichnung: "Tagesgeld", umsaetze: [] },
  { key: "ruecklage", iban: RUECKLAGE, inhaber: "Rücklage", umsaetze: [] },
  { key: "karte", inhaber: "Kreditkarte", umsaetze: [] },
];

let page: Page;
let pageErrors: string[] = [];
let api: EnableBankingAttrappe;

test.beforeAll(async ({ browser }) => {
  ({ page, pageErrors } = await durchlaufSeite(browser));
  api = await enableBankingAttrappe({
    port: EB_KONTENWAHL_PORT,
    rueckleitung: `http://localhost:${portFuer("eb-kontenwahl")}/api/bank/callback`,
    banken: [{ name: "Testbank", tage: 90, konten: KONTEN }],
  });
});

test.afterAll(async () => {
  await page.context().close();
  await api?.schliessen();
});

test.afterEach(() => {
  expect(pageErrors).toEqual([]);
});

const wahl = () => page.getByRole("form", { name: "Konten wählen" });
const konto = (name: string) => wahl().getByRole("checkbox", { name });
const meldung = () => page.getByRole("status").filter({ hasText: "Testbank verbunden" });
const banken = () => page.getByRole("region", { name: "Banken", exact: true });
const zeile = (text: string) => banken().locator("tbody tr").filter({ hasText: text });
/** Öffnet `⋯` der Zeile und gibt den Punkt zurück */
async function punkt(z: Locator, name: string): Promise<Locator> {
  await z.getByRole("button", { name: /^Weitere Aktionen für / }).click();
  return page.getByRole("menuitem", { name, exact: true });
}

/** Über Enable Banking bei der Testbank freigeben; die Bank leitet zurück zur Wahl */
async function anmelden() {
  await gehe(page, "/bank");
  await bankVerbinden(page, "Online-Banking über Enable Banking (PSD2)");
  await page.getByRole("button", { name: "Weiter zur Bank" }).click();
  await page.getByRole("link", { name: "Freigeben" }).click();
  await page.waitForURL(/\/bank\?.*wahl=/);
  await expect(wahl()).toBeVisible();
}

test("Einrichten und Zugang zu Enable Banking speichern", async () => {
  await einrichten(page);
  await gehe(page, "/einstellungen?bereich=bank");
  const card = page.getByRole("form", { name: "Automatischer Kontoabruf" });
  // Die Karte beginnt eingeklappt
  await card.getByRole("button", { name: "Automatischer Kontoabruf", exact: true }).click();
  await card.getByLabel("Privater Schlüssel (.pem)").setInputFiles(api.schluesseldatei());
  await card.getByRole("button", { name: "Prüfen und speichern" }).click();
  await expect(card.getByText("Zugang geprüft und verschlüsselt gespeichert")).toBeVisible();
});

test("Nach der Freigabe bei der Bank: Konten wählen, nur die gewählten legt Haben an und ruft sie ab", async () => {
  await anmelden();
  // Alle vorgewählt; der Name aus product, details oder name der Bank
  await expect(wahl().getByRole("group", { name: "Konten bei Testbank" })).toBeVisible();
  for (const name of ["Girokonto …9890", "Tagesgeld …2051", "Rücklage …6199"]) await expect(konto(name)).toBeChecked();
  await expect(wahl()).toContainText("1 Konten ohne IBAN (z. B. Kreditkarten) werden nicht abgerufen.");
  await expect(wahl()).toContainText("einschränken kannst du sie nur bei der Bank");
  // Bis zur Wahl ruft Haben nichts ab
  expect(api.anfragen.filter((a) => a.startsWith("Umsätze"))).toEqual([]);

  // Barrierefrei am Desktop und am Handy, die Kontraste auch dunkel (die übrigen Farben prüft src/lib/theme-kontrast.test.ts);
  // die Wahl bleibt offen, solange sie in der Adresse steht
  const adresse = new URL(page.url());
  const pfad = `${adresse.pathname}${adresse.search}`;
  await ohneAxeVerstoesse(page, [pfad]);
  await page.evaluate(() => localStorage.setItem("haben-modus", "dunkel"));
  await gehe(page, pfad);
  expect(await axeVerstoesse(page, ["color-contrast", "link-in-text-block"])).toEqual([]);
  await page.evaluate(() => localStorage.removeItem("haben-modus"));
  await gehe(page, pfad);

  // Ohne Haken sagt das Feld, was fehlt
  for (const name of ["Girokonto …9890", "Tagesgeld …2051", "Rücklage …6199"]) await konto(name).uncheck();
  await wahl().getByRole("button", { name: "Übernehmen" }).click();
  await expect(konto("Girokonto …9890")).toHaveAccessibleDescription(/Wähle mindestens ein Konto\./);

  await konto("Girokonto …9890").check();
  await konto("Rücklage …6199").check();
  await wahl().getByRole("button", { name: "Übernehmen" }).click();
  await expect(meldung()).toContainText("Testbank verbunden, 1 neue Umsätze.");
  await expect(meldung()).toContainText("Neu angelegt: Testbank Girokonto …9890, Testbank Rücklage …6199.");
  await expect(wahl()).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has("wahl")).toBe(false);
  await gehe(page, "/einstellungen?bereich=bank");
  await expect(zeile("Testbank Girokonto …9890")).toHaveCount(1);
  await expect(zeile("Testbank Rücklage …6199")).toHaveCount(1);
  await expect(zeile("Tagesgeld")).toHaveCount(0);
  expect(await axeVerstoesse(page)).toEqual([]);
});

test("„Konten wählen“ an der Verbindung ändert die Konten ohne neue Anmeldung bei der Bank", async () => {
  await gehe(page, "/einstellungen?bereich=bank");
  await (await punkt(zeile("Testbank Girokonto …9890"), "Konten wählen …")).click();
  await expect(wahl()).toBeVisible();
  await expect(konto("Girokonto …9890")).toBeChecked();
  await expect(konto("Tagesgeld …2051")).not.toBeChecked();
  await expect(konto("Rücklage …6199")).toBeChecked();

  await konto("Tagesgeld …2051").check();
  await konto("Rücklage …6199").uncheck();
  await wahl().getByRole("button", { name: "Übernehmen" }).click();
  await expect(meldung()).toContainText("Neu angelegt: Testbank Tagesgeld …2051.");
  await expect(meldung()).toContainText("Nicht mehr abgerufen: Testbank Rücklage …6199.");
  expect(api.anfragen.filter((a) => a === "POST /sessions")).toHaveLength(1);
  // Die Rücklage bleibt mit ihren Daten als Konto ohne Abruf
  await expect(zeile("Testbank Rücklage …6199")).not.toContainText("Testbank · Abruf");
  await expect(zeile("Testbank Tagesgeld …2051")).toContainText("Testbank · Abruf");
});

test("Eine offene Wahl bleibt nach „Abbrechen“ an der Verbindung; neu verbunden wählt Haben die bisher abgerufenen vor", async () => {
  const [bisherige] = api.sitzungen();
  await anmelden();
  await expect(konto("Girokonto …9890")).toBeChecked();
  await expect(konto("Tagesgeld …2051")).toBeChecked();
  await expect(konto("Rücklage …6199")).not.toBeChecked();
  await wahl().getByRole("button", { name: "Abbrechen" }).click();
  await expect(wahl()).toHaveCount(0);

  // Die offene Wahl steht unter Verbindungen, bis jemand wählt
  await gehe(page, "/einstellungen?bereich=bank");
  const offen = zeile("Konten noch nicht gewählt");
  await expect(offen).toContainText("Wahl offen");
  await offen.getByRole("button", { name: "Konten wählen" }).click();
  await expect(wahl()).toBeVisible();
  await expect(konto("Girokonto …9890")).toBeChecked();
  await expect(konto("Tagesgeld …2051")).toBeChecked();
  await wahl().getByRole("button", { name: "Übernehmen" }).click();
  await expect(meldung()).toContainText("Testbank verbunden");
  // Die bisherige Zustimmung hat keine Konten mehr: Haben beendet sie auch bei Enable Banking
  expect(api.sitzungen()).toHaveLength(1);
  expect(api.sitzungen()).not.toContainEqual(bisherige);
  await expect(zeile("Konten noch nicht gewählt")).toHaveCount(0);
});

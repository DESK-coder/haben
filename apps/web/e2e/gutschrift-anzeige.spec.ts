import { expect, type Locator, type Page, test } from "@playwright/test";
import { testClient } from "../src/server/test-db-client.ts";
import { day } from "./daten.ts";
import { databaseUrlFuer } from "./durchlaeufe.ts";
import { axeVerstoesse, CUSTOMERS, durchlaufSeite, einrichten, kontaktAnlegen, kundeWaehlen, ueberSchnellsuche } from "./einrichtung.ts";
import { axeInAllenAnsichten, datei, formularOeffnen, fremdesPdf, rueckfrage, uebernehmen } from "./fremdrechnung-formular.ts";
import { gehe } from "./warten.ts";

/**
 * Eine übernommene Gutschrift, die der Kunde im Gutschriftverfahren ausgestellt hat, heißt überall „Gutschrift“ (#3744):
 * im Formular ab dem Haken, danach in Liste, Vorschaufenster, Detailseite, Schnellsuche, Kontaktverlauf und Mahnung.
 * Eine Rechnung daneben heißt wie bisher. Beispiel aus dem Issue: GS-2026-12 über 119,00 €.
 */
test.describe.configure({ mode: "serial" });

let page: Page;
let pageErrors: string[] = [];

test.beforeAll(async ({ browser }) => {
  ({ page, pageErrors } = await durchlaufSeite(browser));
});

test.afterAll(async () => {
  await page.context().close();
});

const KUNDE = `${CUSTOMERS[0]!.name} · ${CUSTOMERS[0]!.city}`;
const GUTSCHRIFT = "GS-2026-12";
const RECHNUNG = "FS-2026-12";
/** „E-Rechnung“ ist der Name des Dateiformats und bleibt */
const RECHNUNG_WORT = /(?<!E-)Rechnung/;
const haken = () => page.getByLabel("Der Kunde hat diese Rechnung ausgestellt (Gutschrift)");

/** Sichtbarer Text ohne den Haken, der die Rechnung erklärt, und ohne die Einträge der Auswahlen */
async function textOhneHaken(bereich: Locator): Promise<string> {
  return bereich.evaluate((element) => {
    const kopie = element.cloneNode(true) as HTMLElement;
    for (const weg of kopie.querySelectorAll(".checkbox-hinted, select, option, [role=listbox]")) weg.remove();
    return kopie.textContent ?? "";
  });
}

async function angaben(nummer: string, felder: { nummer: string; datum: string }): Promise<void> {
  await page.getByLabel(felder.nummer).fill(nummer);
  await page.getByLabel(felder.datum).fill(day(-40));
  await page.getByLabel("Fällig am").fill(day(-20));
  await kundeWaehlen(page, KUNDE);
  await page.getByLabel("Netto 1 (€)").fill("100,00");
  await page.getByLabel("Steuer 1 (€)").fill("19,00");
}

const zeile = (nummer: string) => page.locator(".doc-wrap", { hasText: nummer });

test("Einrichtung mit einem Kunden", async () => {
  await einrichten(page);
  await kontaktAnlegen(page, CUSTOMERS[0]!);
});

test("Mit dem Haken spricht das ganze Formular von der Gutschrift, ohne ihn von der Rechnung", async () => {
  await formularOeffnen(page);
  await datei(page, `${GUTSCHRIFT}.pdf`, await fremdesPdf(page, GUTSCHRIFT));
  await haken().check();
  const formular = page.getByRole("form", { name: "Angaben zur Gutschrift" });
  await expect(formular).toBeVisible();
  await angaben(GUTSCHRIFT, { nummer: "Nummer der Gutschrift", datum: "Gutschriftdatum" });
  await formular.locator("summary", { hasText: "So wird gebucht" }).click();
  await expect(formular.getByRole("table").locator("tfoot")).toContainText("119,00 €");
  expect(await textOhneHaken(formular)).not.toMatch(RECHNUNG_WORT);
  await axeInAllenAnsichten(page, "Angaben zur Gutschrift");

  // Zurück zur Rechnung: dieselben Stellen wie bisher
  await haken().uncheck();
  await expect(page.getByRole("form", { name: "Angaben zur Rechnung" })).toBeVisible();
  await expect(page.getByLabel("Rechnungsdatum")).toHaveValue(day(-40).split("-").reverse().join("."));
  await haken().check();

  const frage = await rueckfrage(page);
  await expect(frage).toContainText(`Gutschrift ${GUTSCHRIFT} übernehmen?`);
  await expect(frage).not.toContainText("Rechnung");
  await frage.getByRole("button", { name: "Übernehmen", exact: true }).click();
  await page.waitForURL(/rechnungen\/[0-9a-f-]{36}$/);
});

test("Detailseite: Titel, Tab, Datum und Rückfrage nennen die Gutschrift", async () => {
  await expect(page.getByRole("heading", { name: `Gutschrift ${GUTSCHRIFT}`, level: 1 })).toBeVisible();
  await expect(page).toHaveTitle(new RegExp(`Gutschrift ${GUTSCHRIFT}`));
  await expect(page.getByText("Gutschriftdatum")).toBeVisible();
  await expect(page.getByText("Rechnungsdatum")).toHaveCount(0);
  // Alle Karten der Seite; „Rechnungskorrektur“ heißt weiter so
  const karten = ((await page.locator(".grid-main").textContent()) ?? "").replaceAll("Rechnungskorrektur", "");
  expect(karten).toContain("Mit der Gutschrift festgeschrieben");
  expect(karten).not.toMatch(RECHNUNG_WORT);
  expect(await axeVerstoesse(page)).toEqual([]);

  await page.getByRole("button", { name: "Stornieren" }).click();
  const frage = page.getByRole("dialog");
  await expect(frage).toContainText("Gutschrift stornieren?");
  await expect(frage).toContainText(GUTSCHRIFT);
  await expect(frage).not.toContainText("Rechnung stornieren");
  await frage.getByRole("button", { name: "Abbrechen" }).click();
});

test("Liste, Vorschaufenster, Schnellsuche und Kontaktverlauf nennen sie Gutschrift, die Rechnung daneben nicht", async () => {
  await formularOeffnen(page);
  await datei(page, `${RECHNUNG}.pdf`, await fremdesPdf(page, RECHNUNG));
  await angaben(RECHNUNG, { nummer: "Rechnungsnummer", datum: "Rechnungsdatum" });
  await uebernehmen(page);
  await expect(page.getByRole("heading", { name: `Rechnung ${RECHNUNG}`, level: 1 })).toBeVisible();

  await gehe(page, "/rechnungen");
  await expect(zeile(GUTSCHRIFT)).toContainText("Gutschrift");
  await expect(zeile(RECHNUNG)).not.toContainText("Gutschrift");
  expect(await axeVerstoesse(page)).toEqual([]);

  await zeile(GUTSCHRIFT)
    .getByRole("button", { name: /Vorschau/ })
    .click();
  const fenster = page.getByRole("dialog");
  await expect(fenster.getByRole("region", { name: "Daten der Gutschrift" })).toBeVisible();
  await expect(fenster.getByRole("link", { name: "Zur Gutschrift" })).toBeVisible();
  await page.keyboard.press("Escape");
  await zeile(RECHNUNG)
    .getByRole("button", { name: /Vorschau/ })
    .click();
  await expect(fenster.getByRole("region", { name: "Rechnungsdaten" })).toBeVisible();
  await page.keyboard.press("Escape");

  // Mit dem Kunden: Die Schnellsuche findet auch die Buchung „Gutschrift … aus dem Fremdsystem“
  await ueberSchnellsuche(page, GUTSCHRIFT, new RegExp(`^Gutschrift ${GUTSCHRIFT} ${CUSTOMERS[0]!.name}`));
  await expect(page.getByRole("heading", { name: `Gutschrift ${GUTSCHRIFT}`, level: 1 })).toBeVisible();
  await ueberSchnellsuche(page, RECHNUNG, new RegExp(`^Rechnung ${RECHNUNG} ${CUSTOMERS[0]!.name}`));
  await expect(page.getByRole("heading", { name: `Rechnung ${RECHNUNG}`, level: 1 })).toBeVisible();

  await gehe(page, "/kontakte");
  await page.getByRole("link", { name: new RegExp(CUSTOMERS[0]!.name) }).click();
  await expect(page.getByRole("link", { name: new RegExp(`${GUTSCHRIFT}.*Gutschrift|Gutschrift.*${GUTSCHRIFT}`) })).toBeVisible();
  await expect(page.getByRole("link", { name: new RegExp(`${RECHNUNG}.*Rechnung|Rechnung.*${RECHNUNG}`) })).toBeVisible();
  // Am Handy ohne die Spalte „Art“
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByRole("link", { name: new RegExp(GUTSCHRIFT) }).getByText("· Gutschrift")).toBeVisible();
  await expect(page.getByRole("link", { name: new RegExp(RECHNUNG) })).not.toContainText("Gutschrift");
  expect(await axeVerstoesse(page)).toEqual([]);
  await page.setViewportSize(desktop);
});

test("Mahnung: Seite, Einleitung und Rückfrage nennen die Gutschrift", async () => {
  const sql = testClient(databaseUrlFuer("gutschrift-anzeige"), { max: 1, onnotice: () => {} });
  try {
    const [row] = await sql`select id, document_type from invoices where number = ${GUTSCHRIFT}`;
    expect(row!.document_type).toBe("gutschrift");
    await gehe(page, `/rechnungen/mahnwesen/${row!.id as string}`);
  } finally {
    await sql.end();
  }
  await expect(page.getByText(`Gutschrift ${GUTSCHRIFT} an ${CUSTOMERS[0]!.name}`)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Einleitung", exact: true })).toHaveValue(/Für die folgende Gutschrift/);
  await expect(page.getByText(`Rechnung ${GUTSCHRIFT}`)).toHaveCount(0);
  expect(await axeVerstoesse(page)).toEqual([]);

  await page.locator(".page-head").getByRole("button", { name: "Zahlungserinnerung erstellen" }).click();
  const frage = page.getByRole("dialog");
  await expect(frage).toContainText(`Gutschrift${GUTSCHRIFT}`);
  await expect(frage).not.toContainText("Rechnung");
  await frage.getByRole("button", { name: "Abbrechen" }).click();
});

test("keine Fehler in der Konsole", () => {
  expect(pageErrors).toEqual([]);
});

import AxeBuilder from "@axe-core/playwright";
import { MONTHS } from "@haben/core";
import { expect, type Page, test } from "@playwright/test";
import { testClient } from "../src/server/test-db-client.ts";
import { abzugEinspielen } from "./abzug.ts";
import { YEAR } from "./daten.ts";
import { type Durchlauf, databaseUrlFuer } from "./durchlaeufe.ts";
import { bestaetigen, durchlaufSeite, faktenZeigen, ohneAxeVerstoesse, searchCombobox, trefferliste } from "./einrichtung.ts";
import { LAPTOP } from "./kopfzeile.ts";
import { pickOption } from "./pick-option.ts";
import { gehe } from "./warten.ts";

/**
 * Abschnitt von belege-steuern (#1742) mit eigenem Server und eigener Datenbank: Pauschalen und Monatsauswahl.
 * Getrennt von belege-steuern-einstellungen, damit beide unter 240 s bleiben (e2e/dauern.ts). Beginnt mit dem Abzug
 * nach Einrichtung und Steuerdaten in belege-steuern.spec.ts (e2e/abzug.ts).
 */

const DURCHLAUF = "belege-steuern-pauschalen" satisfies Durchlauf;

test.describe.configure({ mode: "serial" });

let page: Page;
let pageErrors: string[] = [];

test.beforeAll(async ({ browser }) => {
  ({ page, pageErrors } = await durchlaufSeite(browser, await abzugEinspielen("belege-steuern", DURCHLAUF)));
});

test.afterAll(async () => {
  await page.context().close();
});

const go = (path: string) => gehe(page, path);

test("Pauschalen: Homeoffice, Fahrt, Verpflegung und Storno", async () => {
  await go("/pauschalen");
  await expect(page.getByRole("heading", { name: /^Pauschalen \d{4}$/, level: 1 })).toBeVisible();
  const neu = page.getByRole("region", { name: "Pauschale eintragen" });

  const homeoffice = neu.getByRole("form", { name: "Homeoffice-Pauschale" });
  await homeoffice.getByLabel("Tage im Homeoffice", { exact: true }).fill("12");
  await homeoffice.getByRole("button", { name: "72,00\u00a0€ buchen" }).click();
  await expect(neu.getByRole("status")).toHaveText("Homeoffice-Pauschale über 72,00\u00a0€ gebucht.");

  await pickOption(neu.getByRole("combobox", { name: "Art der Pauschale" }), "Fahrt");
  const fahrt = neu.getByRole("form", { name: "Fahrt mit dem Privatfahrzeug" });
  await fahrt.getByLabel("Anlass und Ziel", { exact: true }).fill("Workshop Nordwerk, Karlsruhe");
  await fahrt.getByLabel("Kilometer einfach", { exact: true }).fill("42,5");
  await fahrt.getByRole("button", { name: "25,50\u00a0€ buchen" }).click();
  await expect(neu.getByRole("status")).toHaveText("Fahrt über 25,50\u00a0€ gebucht.");

  await pickOption(neu.getByRole("combobox", { name: "Art der Pauschale" }), "Verpflegung");
  const verpflegung = neu.getByRole("form", { name: "Verpflegungsmehraufwand" });
  await verpflegung.getByLabel("Anlass und Ort", { exact: true }).fill("Kundenprojekt, München");
  await verpflegung.getByRole("combobox", { name: /^Reisetag/ }).selectOption("ganztag");
  await expect(verpflegung.getByRole("checkbox")).toHaveCount(0);
  await verpflegung.getByRole("button", { name: "28,00\u00a0€ buchen" }).click();
  await expect(neu.getByRole("status")).toHaveText("Verpflegungsmehraufwand über 28,00\u00a0€ gebucht.");

  const liste = page.getByRole("region", { name: /^Eingetragen in/ });
  await expect(liste.getByRole("row")).toHaveCount(4);
  const zeile = liste.getByRole("row").filter({ hasText: "Karlsruhe" });
  await zeile.getByRole("button", { name: "Stornieren" }).click();
  // Ein Storno nennt dasselbe wie das, was es zurücknimmt (DESIGN.md, Rückfragen): Anlass, Strecke und Fahrzeug wie in der Liste
  await faktenZeigen(page, "Datum", "Anlass und Ziel", "Angaben", "Betrag");
  await expect(page.getByRole("dialog")).toContainText("Workshop Nordwerk, Karlsruhe");
  await expect(page.getByRole("dialog")).toContainText("85 km (hin und zurück) · Auto");
  await expect(page.getByRole("dialog").locator("dd").first()).toHaveText(/^\d{2}\.\d{2}\.\d{4}$/);
  await bestaetigen(page, "Stornieren");
  await expect(zeile.getByText("Storniert", { exact: true })).toBeVisible();
  await expect(page.getByText("100,00\u00a0€", { exact: true })).toBeVisible();
});

// #676: Sätze aus dem BMF-Schreiben 2026 (5. Dezember 2025), deshalb fest im Jahr 2026 und nicht im laufenden
test("Pauschalen: Verpflegung im Ausland mit dem Satz des Ortes aus dem BMF-Schreiben", async () => {
  await go("/pauschalen?jahr=2025");
  const alt = page.getByRole("region", { name: "Pauschale eintragen" });
  await pickOption(alt.getByRole("combobox", { name: "Art der Pauschale" }), "Verpflegung");
  const altesFormular = alt.getByRole("form", { name: "Verpflegungsmehraufwand" });
  await searchCombobox(altesFormular.getByRole("combobox", { name: "Land", exact: true }), "Albanien");
  await trefferliste(page)
    .getByRole("option", { name: /^Albanien/ })
    .click();
  await expect(altesFormular.getByRole("button", { name: "18,00\u00a0€ buchen" })).toBeVisible();
  // Die Liste gehört zum gewählten Jahr. Ein Datum aus 2026 dürfte nicht mit der Vorschau für 2025 gebucht werden.
  await altesFormular.getByLabel("Datum", { exact: true }).fill("2026-01-01");
  await altesFormular.getByLabel("Anlass und Ort", { exact: true }).fill("Jahresgrenze");
  await altesFormular.getByRole("button", { name: /buchen$/ }).click();
  await expect(altesFormular.getByLabel("Datum", { exact: true })).toHaveAttribute("aria-invalid", "true");
  await expect(altesFormular.getByText("Wähle einen Tag vom 01.01.2025 bis 31.12.2025.")).toBeVisible();

  await go("/pauschalen?jahr=2026");
  const neu = page.getByRole("region", { name: "Pauschale eintragen" });
  await pickOption(neu.getByRole("combobox", { name: "Art der Pauschale" }), "Verpflegung");
  const verpflegung = neu.getByRole("form", { name: "Verpflegungsmehraufwand" });
  await verpflegung.getByLabel("Anlass und Ort", { exact: true }).fill("Workshop Alpenblick, Bern");
  await verpflegung.getByRole("combobox", { name: /^Reisetag/ }).selectOption("ganztag");
  // Ohne Wahl gilt das Inland; keine Mahlzeitenkürzung für Einzelunternehmen (BMF 23.12.2014, Rn. 12).
  await expect(verpflegung.getByRole("button", { name: "28,00\u00a0€ buchen" })).toBeVisible();
  const land = verpflegung.getByRole("combobox", { name: "Land", exact: true });
  await searchCombobox(land, "bern");
  await trefferliste(page)
    .getByRole("option", { name: /^Schweiz – Bern/ })
    .click();
  await expect(land).toHaveValue("Schweiz – Bern");
  await expect(land).toHaveAccessibleDescription(/^82,00\u00a0€ voller Tag, 55,00\u00a0€ An- und Abreisetag/);
  await verpflegung.getByRole("button", { name: "82,00\u00a0€ buchen" }).click();
  await expect(neu.getByRole("status")).toHaveText("Verpflegungsmehraufwand über 82,00\u00a0€ gebucht.");

  const zeile = page
    .getByRole("region", { name: /^Eingetragen in/ })
    .getByRole("row")
    .filter({ hasText: "Workshop Alpenblick" });
  await expect(zeile).toContainText("Voller Tag (24 Stunden unterwegs) · Schweiz – Bern");
  await zeile.getByRole("button", { name: "Stornieren" }).click();
  await bestaetigen(page, "Stornieren");
  await expect(zeile.getByText("Storniert", { exact: true })).toBeVisible();
});

test("Pauschalen: fehlende Angaben stehen nach dem Druck auf Buchen am Feld, gebucht wird nichts", async () => {
  await go("/pauschalen");
  const neu = page.getByRole("region", { name: "Pauschale eintragen" });
  const liste = page.getByRole("region", { name: /^Eingetragen in/ });
  const zeilen = await liste.getByRole("row").count();

  // Vor dem ersten Druck kein Fehler, auch wenn das Feld leer ist
  const homeoffice = neu.getByRole("form", { name: "Homeoffice-Pauschale" });
  const tage = homeoffice.getByLabel("Tage im Homeoffice", { exact: true });
  await expect(tage).not.toHaveAttribute("aria-invalid");
  await homeoffice.getByRole("button", { name: "Buchen" }).click();
  await expect(tage).toBeFocused();
  await expect(tage).toHaveAccessibleDescription("Trag die Tage ein.");
  await tage.fill("0");
  await expect(tage).toHaveAccessibleDescription("Mindestens ein Tag.");

  // Mehrere Fehler: alle am Feld, der Fokus im ersten
  await pickOption(neu.getByRole("combobox", { name: "Art der Pauschale" }), "Fahrt");
  const fahrt = neu.getByRole("form", { name: "Fahrt mit dem Privatfahrzeug" });
  await fahrt.getByLabel("Datum", { exact: true }).fill(`${YEAR - 1}-12-31`);
  await fahrt.getByRole("button", { name: "Buchen" }).click();
  await expect(fahrt.getByLabel("Datum", { exact: true })).toBeFocused();
  await expect(fahrt.getByLabel("Datum", { exact: true })).toHaveAccessibleDescription(/^Wähle einen Tag vom 01\.01\.\d{4} bis/);
  await expect(fahrt.getByLabel("Anlass und Ziel", { exact: true })).toHaveAccessibleDescription("Trag Anlass und Ziel ein.");
  await expect(fahrt.getByLabel("Kilometer einfach", { exact: true })).toHaveAccessibleDescription("Trag die Kilometer ein.");
  // Der Knopf nennt den Betrag, den der Server bucht: 12,34 km zählen wie dort als 12,3 km, hin und zurück 24,6 km × 0,30 € (#2359)
  await fahrt.getByLabel("Kilometer einfach", { exact: true }).fill("12,34");
  await expect(fahrt.getByRole("button", { name: "7,38 € buchen" })).toBeVisible();

  // Auch Verpflegung prüft fehlende Angaben am Feld, ohne eine Buchung anzulegen.
  await pickOption(neu.getByRole("combobox", { name: "Art der Pauschale" }), "Verpflegung");
  const verpflegung = neu.getByRole("form", { name: "Verpflegungsmehraufwand" });
  await verpflegung.getByRole("button", { name: /buchen$/ }).click();
  await expect(verpflegung.getByLabel("Anlass und Ort", { exact: true })).toBeFocused();
  await expect(verpflegung.getByLabel("Anlass und Ort", { exact: true })).toHaveAccessibleDescription("Trag Anlass und Ort ein.");

  await expect(neu.getByRole("status")).toHaveCount(0);
  await expect(liste.getByRole("row")).toHaveCount(zeilen);
});

test("Pauschalen: Fahrt übernimmt beim Wechsel des Jahres das Vorgabedatum des neuen Jahres", async () => {
  await go("/pauschalen");
  const neu = page.getByRole("region", { name: "Pauschale eintragen" });
  await pickOption(neu.getByRole("combobox", { name: "Art der Pauschale" }), "Fahrt");
  const fahrt = neu.getByRole("form", { name: "Fahrt mit dem Privatfahrzeug" });
  await page
    .getByRole("navigation", { name: "Jahr wählen" })
    .getByLabel("Jahr", { exact: true })
    .selectOption(String(YEAR - 1));
  await expect(page.getByRole("heading", { name: `Pauschalen ${YEAR - 1}`, level: 1 })).toBeVisible();
  await expect(fahrt.getByLabel("Datum", { exact: true })).toHaveValue(`31.12.${YEAR - 1}`);
});

test("Pauschalen: Entfernungspauschale für Wege zur Betriebsstätte und Storno (#895)", async () => {
  await go("/pauschalen");
  const neu = page.getByRole("region", { name: "Pauschale eintragen" });
  await pickOption(neu.getByRole("combobox", { name: "Art der Pauschale" }), "Wege zur Betriebsstätte");
  const wege = neu.getByRole("form", { name: "Wege zwischen Wohnung und Betriebsstätte" });
  await wege.getByLabel("Tage an der Betriebsstätte", { exact: true }).fill("15");
  // Mit Komma wie bei „Fahrt“: 12,5 km zählen als 12 volle Kilometer, nicht als 125
  await wege.getByLabel("Kilometer einfach", { exact: true }).fill("12,5");
  // Ohne Betriebsstätte bleibt „Buchen“ bedienbar; der Druck schreibt den Fehler ans Feld und setzt den Fokus dorthin (DESIGN.md, Gesperrte Knöpfe)
  const betriebsstaette = wege.getByLabel("Betriebsstätte", { exact: true });
  await wege.getByRole("button", { name: "68,40 € buchen" }).click();
  await expect(betriebsstaette).toBeFocused();
  await expect(betriebsstaette).toHaveAttribute("aria-invalid", "true");
  await expect(betriebsstaette).toHaveAccessibleDescription("Trag die Betriebsstätte ein.");
  await betriebsstaette.fill("Praxis Musterstadt");
  await expect(betriebsstaette).not.toHaveAttribute("aria-invalid");
  // ab 2026 0,38 € je Kilometer: 15 Tage × 12 km
  await wege.getByRole("button", { name: "68,40 € buchen" }).click();
  await expect(neu.getByRole("status")).toHaveText("Entfernungspauschale über 68,40 € gebucht.");

  const liste = page.getByRole("region", { name: /^Eingetragen in/ });
  const zeile = liste.getByRole("row").filter({ hasText: "Praxis Musterstadt" });
  await expect(zeile).toHaveCount(1);
  await zeile.getByRole("button", { name: "Stornieren" }).click();
  // Der Monat mit Jahr, dazu Betriebsstätte, Tage und Kilometer wie bei der Buchung
  await faktenZeigen(page, "Monat", "Betriebsstätte", "Angaben", "Betrag");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Praxis Musterstadt");
  await expect(dialog).toContainText("15 Tage × 12 km einfache Entfernung");
  await expect(dialog.locator("dd").first()).toHaveText(/^[A-ZÄÖÜ][a-zä]+ \d{4}$/);
  await bestaetigen(page, "Stornieren");
  await expect(zeile.getByText("Storniert", { exact: true })).toBeVisible();
});

// #2391: Die Jahrespauschale ermäßigt sich je vollem Monat ohne Mittelpunkt; welche das sind, steht erst am Jahresende
// fest. Vor dem 31.12. des Jahres steht deshalb statt des Formulars der Grund. 2100 liegt immer davor; dass 2025 das
// Formular zeigt, prüft der Test der Monats-Kästchen.
test("Pauschalen: Jahrespauschale Arbeitszimmer erst ab dem 31.12. des Jahres", async () => {
  await go("/pauschalen?jahr=2100");
  const spaet = page.getByRole("region", { name: "Pauschale eintragen" });
  await pickOption(spaet.getByRole("combobox", { name: "Art der Pauschale" }), "Arbeitszimmer (Jahr)");
  await expect(
    spaet.getByText(
      "Die Jahrespauschale 2100 kannst du ab dem 31.12.2100 buchen. Erst dann steht fest, in welchen Monaten das Arbeitszimmer der Mittelpunkt deiner Arbeit war.",
    ),
  ).toBeVisible();
  await expect(spaet.getByRole("form", { name: "Jahrespauschale Arbeitszimmer" })).toHaveCount(0);
});

// #3000: Der Feldname hing per `htmlFor` am ersten Kästchen, es hieß „Monate mit Mittelpunkt Januar“, und die Gruppe hatte
// keinen Namen. Jetzt benennt die Gruppe sich selbst (FieldGroup), jedes Kästchen heißt nur wie sein Monat, und der Fehler
// steht an der Gruppe; der Fokus geht aufs erste Kästchen, weil das fieldset selbst keinen nimmt.
test("Pauschalen: Monats-Kästchen der Jahrespauschale tragen ihren eigenen Namen (#3000)", async () => {
  await go("/pauschalen?jahr=2025");
  const neu = page.getByRole("region", { name: "Pauschale eintragen" });
  await pickOption(neu.getByRole("combobox", { name: "Art der Pauschale" }), "Arbeitszimmer (Jahr)");
  const formular = neu.getByRole("form", { name: "Jahrespauschale Arbeitszimmer" });

  const monate = formular.getByRole("group", { name: "Monate mit Mittelpunkt", exact: true });
  await expect(monate).toBeVisible();
  for (const name of MONTHS) await expect(monate.getByRole("checkbox", { name, exact: true })).toBeVisible();

  await formular.getByRole("button", { name: "Buchen" }).click();
  await expect(monate).toHaveAccessibleDescription("Wähl mindestens einen Monat mit Mittelpunkt.");
  const januar = monate.getByRole("checkbox", { name: "Januar", exact: true });
  await expect(januar).toBeFocused();
  // Der Fokus kommt hier vom Mausklick auf „Buchen“, da greift `:focus-visible` der Feldregel nicht; das Kästchen trägt
  // seinen Ring über `.monats-haken input:focus` (styles.css, DESIGN.md › Felder). Ohne die Regel steht `outlineStyle: none`.
  const ring = await januar.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    el.parentElement?.append(probe);
    const akzent = getComputedStyle(probe).color;
    probe.remove();
    const stil = getComputedStyle(el);
    return { art: stil.outlineStyle, breite: stil.outlineWidth, abstand: stil.outlineOffset, farbe: stil.outlineColor, akzent };
  });
  expect(ring, "Ring am fokussierten Kästchen").toMatchObject({ art: "solid", breite: "2px", abstand: "-1px" });
  // Das Kästchen ist ein natives Kontrollkästchen: es malt mit `accent-color`, der Ring liegt als Kontur darüber
  expect(ring.farbe, "Ring in der Akzentfarbe").toBe(ring.akzent);
  // Der Ring gehört ums Kästchen, nicht um das Feld: `min-height: var(--control-h)` an `.field input` machte daraus einen
  // 13 × 40 px hohen Kasten, und die Kontur zog sich um ihn. Gemessen wird deshalb die Kastengröße selbst (#3059)
  const kasten = await januar.boundingBox();
  expect(kasten, "Kästchen ist messbar").not.toBeNull();
  expect({ breite: Math.round(kasten?.width ?? 0), hoehe: Math.round(kasten?.height ?? 0) }, "Größe des Kästchens in px").toEqual({ breite: 13, hoehe: 13 });
  // Die Klickfläche trägt die Zeile: `.monats-haken-feld` steht auf `min-height: var(--control-h)` (40px, auf Touchgeräten
  // 44px), damit ein Monat wie ein Eingabefeld zu treffen ist. Ohne die Zeile misst sie nur die 19px der Schrift (#3059)
  for (const feld of await monate.locator("label").all()) {
    await expect(feld).toHaveClass(/\bmonats-haken-feld\b/);
    expect((await feld.boundingBox())?.height ?? 0, "Höhe der Klickzeile in px").toBeGreaterThanOrEqual(40);
  }
});

test("Pauschalen: jede Art ohne axe-Verstöße, hell und dunkel, am Desktop und am Handy", async () => {
  // barrierefreiheit.spec.ts prüft /pauschalen nur mit der ersten Art; die übrigen Formulare erscheinen erst nach der Wahl
  const vorher = page.viewportSize();
  for (const modus of ["hell", "dunkel"]) {
    for (const viewport of [LAPTOP, { width: 320, height: 720 }]) {
      await page.setViewportSize(viewport);
      await page.evaluate((m) => localStorage.setItem("haben-modus", m), modus);
      await go("/pauschalen");
      const neu = page.getByRole("region", { name: "Pauschale eintragen" });
      for (const [art, formular] of [
        ["Homeoffice", "Homeoffice-Pauschale"],
        ["Fahrt", "Fahrt mit dem Privatfahrzeug"],
        ["Verpflegung", "Verpflegungsmehraufwand"],
        ["Wege zur Betriebsstätte", "Wege zwischen Wohnung und Betriebsstätte"],
      ] as const) {
        await pickOption(neu.getByRole("combobox", { name: "Art der Pauschale" }), art);
        await expect(neu.getByRole("form", { name: formular })).toBeVisible();
        const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
        expect(
          violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
          `${art}, ${modus}, ${viewport.width} px`,
        ).toEqual([]);
      }
    }
  }
  await page.evaluate(() => localStorage.setItem("haben-modus", "hell"));
  if (vorher) await page.setViewportSize(vorher);
});

test("Pauschalen: Homeoffice-Monat über die Monatsauswahl wählen (#928)", async () => {
  await go("/pauschalen");
  const homeoffice = page.getByRole("region", { name: "Pauschale eintragen" }).getByRole("form", { name: "Homeoffice-Pauschale" });
  const monat = homeoffice.getByLabel("Monat", { exact: true });
  await monat.click();
  const dialog = page.getByRole("dialog", { name: "Monat wählen" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Vorheriges Jahr" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Nächstes Jahr" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(monat).toBeFocused();
  await monat.click();
  await dialog.getByRole("button", { name: `Januar ${YEAR}` }).click();
  await expect(dialog).toBeHidden();
  await expect(monat).toContainText(`Januar ${YEAR}`);
});

test("Monatsauswahl: Tab aus dem offenen Raster schließt es, statt das nächste Feld zu verdecken (#928)", async () => {
  await go("/pauschalen");
  const homeoffice = page.getByRole("region", { name: "Pauschale eintragen" }).getByRole("form", { name: "Homeoffice-Pauschale" });
  const monat = homeoffice.getByLabel("Monat", { exact: true });
  const tage = homeoffice.getByLabel("Tage im Homeoffice", { exact: true });
  await monat.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Monat wählen" });
  await expect(dialog).toBeVisible();
  // Durch Jahreswechsel und Monate bis ins nächste Feld
  for (let i = 0; i < 20 && !(await tage.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(tage).toBeFocused();
  await expect(dialog).toBeHidden();
});

test("Monatsauswahl: offenes Raster ohne axe-Verstöße, hell und dunkel, am Desktop und am Handy (#928)", async () => {
  const vorher = page.viewportSize();
  for (const modus of ["hell", "dunkel"]) {
    for (const viewport of [LAPTOP, { width: 320, height: 720 }]) {
      await page.setViewportSize(viewport);
      await page.evaluate((m) => localStorage.setItem("haben-modus", m), modus);
      await go("/pauschalen");
      const homeoffice = page.getByRole("region", { name: "Pauschale eintragen" }).getByRole("form", { name: "Homeoffice-Pauschale" });
      await homeoffice.getByLabel("Monat", { exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Monat wählen" });
      await expect(dialog).toBeVisible();
      const box = await dialog.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= viewport.width, `${modus}, ${viewport.width} px im Bild`).toBe(true);
      const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
      expect(
        violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
        `${modus}, ${viewport.width} px`,
      ).toEqual([]);
      await page.keyboard.press("Escape");
    }
  }
  await page.evaluate(() => localStorage.setItem("haben-modus", "hell"));
  if (vorher) await page.setViewportSize(vorher);
});

// #484: Das Feld KOST1 erscheint erst, wenn es KOST1-Kostenstellen gibt; die Kostenstelle steht an der Aufwandszeile
test("Pauschalen: KOST1 am Homeoffice in Liste und Journal", async () => {
  await go("/pauschalen?jahr=2024");
  await expect(page.getByRole("region", { name: "Pauschale eintragen" }).getByLabel("Kostenstelle", { exact: true })).toHaveCount(0);
  const sql = testClient(databaseUrlFuer(DURCHLAUF), { max: 1 });
  try {
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', 'e2e-pauschale-kost', true)`;
      await tx`insert into cost_centers (dimension, code, name, created_by) values ('kost1', 'BETRIEB_A', 'Betrieb A', 'e2e-pauschale-kost')`;
    });
    await go("/pauschalen?jahr=2024");
    const neu = page.getByRole("region", { name: "Pauschale eintragen" });
    await pickOption(neu.getByLabel("Kostenstelle", { exact: true }), "BETRIEB_A Betrieb A");
    const homeoffice = neu.getByRole("form", { name: "Homeoffice-Pauschale" });
    await homeoffice.getByLabel("Tage im Homeoffice", { exact: true }).fill("6");
    await homeoffice.getByRole("button", { name: "36,00\u00a0€ buchen" }).click();
    await expect(neu.getByRole("status")).toHaveText("Homeoffice-Pauschale über 36,00\u00a0€ gebucht.");

    const liste = page.getByRole("region", { name: /^Eingetragen in/ });
    await expect(liste.getByRole("columnheader", { name: "KOST1" })).toBeVisible();
    await expect(liste.getByRole("row").filter({ hasText: "Homeoffice" })).toContainText("BETRIEB_A");
    const zeilen =
      await sql`select l.kost1 from journal_lines l join pauschalen p on p.journal_entry_id = l.entry_id where p.date between '2024-01-01' and '2024-12-31' order by l.debit desc`;
    expect(zeilen.map((z) => z.kost1)).toEqual(["BETRIEB_A", null]);
  } finally {
    await sql.end();
  }
});

test("Seiten mit den Daten dieses Abschnitts ohne axe-Verstöße", async () => {
  await ohneAxeVerstoesse(page, ["/pauschalen"]);
});

test("Keine Fehler im Browser", async () => {
  expect(pageErrors).toEqual([]);
});

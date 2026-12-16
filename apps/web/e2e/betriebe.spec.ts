import { expect, test } from "@playwright/test";
import { testClient } from "../src/server/test-db-client.ts";
import { currentYear } from "./daten.ts";
import { databaseUrlFuer } from "./durchlaeufe.ts";
import { axeVerstoesse, durchlaufSeite, einrichten } from "./einrichtung.ts";
import { pickOption } from "./pick-option.ts";
import { gehe } from "./warten.ts";

/*
 * Mehrere Betriebe eines Einzelunternehmers (#484, Stufe 1) in eigener Firma und Datenbank (Durchlauf „betriebe“): einschalten,
 * zweiten Betrieb und KOST1 mit Betrieb anlegen, den Bericht je Betrieb mit Buchungen aus der Datenbank (KOST1 an Rechnungen
 * und Bankbuchungen gibt es noch nicht), ausschalten.
 */
test("Betriebe einschalten, KOST1 zuordnen, Bericht je Betrieb lesen und wieder ausschalten (#484)", async ({ browser }) => {
  const { page, pageErrors } = await durchlaufSeite(browser);
  await einrichten(page);
  await gehe(page, "/einstellungen?bereich=konten");
  const betriebe = page.getByRole("region", { name: "Betriebe", exact: true });
  const kosten = page.getByRole("region", { name: "Kostenstellen", exact: true });
  const neueKost = kosten.getByRole("form", { name: "Neue Kostenstelle" });
  await expect(betriebe.getByRole("form", { name: "Neuer Betrieb" })).toHaveCount(0);
  await expect(neueKost.getByRole("combobox", { name: "Betrieb" })).toHaveCount(0);

  await betriebe.getByRole("checkbox", { name: "Mehrere Betriebe erfassen" }).check();
  await expect(betriebe.getByText("Mehrere Betriebe eingeschaltet.")).toBeVisible();
  // Der erste Betrieb entsteht aus den Firmendaten und ist der Fallback für Zeilen ohne KOST1
  await expect(betriebe.getByText("Für Buchungen ohne KOST1")).toHaveCount(1);

  const neuerBetrieb = betriebe.getByRole("form", { name: "Neuer Betrieb" });
  await expect(neuerBetrieb).toContainText("klärst du mit der Steuerberatung");
  await neuerBetrieb.getByLabel("Name des Betriebs").fill("Lehrtätigkeit");
  await neuerBetrieb.getByRole("button", { name: "Betrieb anlegen" }).click();
  await expect(neuerBetrieb.getByText("Wähle die Einkunftsart.")).toBeVisible();
  await pickOption(neuerBetrieb.getByRole("combobox", { name: "Einkunftsart" }), "Selbständige Arbeit");
  await neuerBetrieb.getByRole("button", { name: "Betrieb anlegen" }).click();
  await expect(betriebe.getByText("Betrieb „Lehrtätigkeit“ angelegt.")).toBeVisible();
  await expect(betriebe.getByRole("group", { name: "Betriebe der Firma" })).toContainText("Selbständige Arbeit");

  // Ein Betrieb ohne Einkunftsart (Firmendaten ohne sie beim Einschalten): Bearbeiten wählt keine vor und verlangt eine Wahl
  const db = testClient(databaseUrlFuer("betriebe"), { max: 1 });
  try {
    await db.begin(async (tx) => {
      await tx`select set_config('haben.actor', 'e2e', true)`;
      await tx`update betriebe set einkunftsart = null where is_fallback`;
    });
  } finally {
    await db.end();
  }
  await gehe(page, "/einstellungen?bereich=konten");
  await expect(betriebe.getByText("Einkunftsart nicht angegeben")).toHaveCount(1);
  await betriebe.getByRole("button", { name: "Betrieb Hauptbetrieb bearbeiten" }).click();
  const einkunftsartFeld = betriebe.getByRole("combobox", { name: "Einkunftsart von Hauptbetrieb" });
  await expect(einkunftsartFeld).toContainText("Bitte wählen");
  await betriebe.getByRole("button", { name: "Speichern" }).click();
  await expect(betriebe.getByText("Wähle die Einkunftsart.")).toBeVisible();
  await expect(betriebe.getByText("Betrieb geändert.")).toHaveCount(0);
  await pickOption(einkunftsartFeld, "Gewerbebetrieb");
  await betriebe.getByRole("button", { name: "Speichern" }).click();
  await expect(betriebe.getByText("Betrieb geändert.")).toBeVisible();
  await expect(betriebe.getByText("Einkunftsart nicht angegeben")).toHaveCount(0);
  // Nach dem Speichern kehrt der Fokus zu „Bearbeiten“ zurück, ebenso nach „Abbrechen“
  const bearbeiten = betriebe.getByRole("button", { name: "Betrieb Hauptbetrieb bearbeiten" });
  await expect(bearbeiten).toBeFocused();
  await bearbeiten.click();
  await betriebe.getByRole("button", { name: "Abbrechen" }).click();
  await expect(bearbeiten).toBeFocused();

  // Ein doppelter Name steht am Feld, das den Fokus bekommt
  await neuerBetrieb.getByLabel("Name des Betriebs").fill("lehrtätigkeit");
  await pickOption(neuerBetrieb.getByRole("combobox", { name: "Einkunftsart" }), "Selbständige Arbeit");
  await neuerBetrieb.getByRole("button", { name: "Betrieb anlegen" }).click();
  await expect(neuerBetrieb.getByText("gibt es schon.")).toBeVisible();
  await expect(neuerBetrieb.getByLabel("Name des Betriebs")).toHaveAttribute("aria-invalid", "true");
  await expect(neuerBetrieb.getByLabel("Name des Betriebs")).toBeFocused();
  // Nichts angelegt: keine Erfolgsmeldung, Name und Einkunftsart bleiben zum Korrigieren stehen
  await expect(betriebe.getByText(/angelegt\./)).toHaveCount(0);
  await expect(neuerBetrieb.getByLabel("Name des Betriebs")).toHaveValue("lehrtätigkeit");
  await expect(neuerBetrieb.getByRole("combobox", { name: "Einkunftsart" })).toContainText("Selbständige Arbeit");
  await neuerBetrieb.getByLabel("Name des Betriebs").fill("");

  // Ebenso beim Bearbeiten: Der doppelte Name steht am Feld, das Formular bleibt offen, „Betrieb geändert.“ erscheint nicht
  await bearbeiten.click();
  const nameVonHauptbetrieb = betriebe.getByLabel("Name von Hauptbetrieb");
  await nameVonHauptbetrieb.fill("Lehrtätigkeit");
  await betriebe.getByRole("button", { name: "Speichern" }).click();
  await expect(betriebe.getByText("Einen Betrieb „Lehrtätigkeit“ gibt es schon.")).toBeVisible();
  await expect(nameVonHauptbetrieb).toHaveAttribute("aria-invalid", "true");
  await expect(nameVonHauptbetrieb).toBeFocused();
  await expect(betriebe.getByText("Betrieb geändert.")).toHaveCount(0);
  await betriebe.getByRole("button", { name: "Abbrechen" }).click();
  await expect(bearbeiten).toBeFocused();
  await expect(betriebe.getByRole("group", { name: "Betriebe der Firma" })).toContainText("Hauptbetrieb");

  // Die Liste bleibt in der Reihenfolge der Anlage: Ein umbenannter Betrieb wandert nicht, der Fokus bleibt auf seinem „Bearbeiten“
  await neuerBetrieb.getByLabel("Name des Betriebs").fill("Zzz Beratung");
  await pickOption(neuerBetrieb.getByRole("combobox", { name: "Einkunftsart" }), "Gewerbebetrieb");
  await neuerBetrieb.getByRole("button", { name: "Betrieb anlegen" }).click();
  await expect(betriebe.getByText("Betrieb „Zzz Beratung“ angelegt.")).toBeVisible();
  await betriebe.getByRole("button", { name: "Betrieb Zzz Beratung bearbeiten" }).click();
  await betriebe.getByLabel("Name von Zzz Beratung").fill("Aaa Beratung");
  await betriebe.getByRole("button", { name: "Speichern" }).click();
  await expect(betriebe.getByText("Betrieb geändert.")).toBeVisible();
  await expect(betriebe.getByRole("button", { name: "Betrieb Aaa Beratung bearbeiten" })).toBeFocused();
  const namen = await betriebe
    .getByRole("group", { name: "Betriebe der Firma" })
    .getByRole("button")
    .evaluateAll((knoepfe) => knoepfe.map((k) => k.getAttribute("aria-label")));
  expect(namen).toEqual(["Betrieb Hauptbetrieb bearbeiten", "Betrieb Lehrtätigkeit bearbeiten", "Betrieb Aaa Beratung bearbeiten"]);

  // Eine KOST1 braucht den gewählten Betrieb, vorgewählt ist keiner; KOST2 hat keinen
  const betriebFeld = neueKost.getByRole("combobox", { name: "Betrieb" });
  await expect(betriebFeld).toBeVisible();
  await expect(betriebFeld).toContainText("Bitte wählen");
  await neueKost.getByLabel("Kennung").fill("PV1");
  await neueKost.getByLabel("Name", { exact: true }).fill("PV-Anlage 1");
  await neueKost.getByRole("button", { name: "Kostenstelle anlegen" }).click();
  await expect(neueKost.getByText("Wähle den Betrieb.")).toBeVisible();
  await expect(kosten.getByText("KOST1 · PV1")).toHaveCount(0);
  await pickOption(betriebFeld, "Hauptbetrieb");
  await neueKost.getByRole("button", { name: "Kostenstelle anlegen" }).click();
  await expect(kosten.getByText("KOST1 · PV1")).toBeVisible();
  await expect(betriebFeld).toContainText("Bitte wählen");
  await expect(kosten.getByText("Betrieb: Hauptbetrieb")).toBeVisible();
  await pickOption(betriebFeld, "Lehrtätigkeit");
  await neueKost.getByLabel("Kennung").fill("LEHRE");
  await neueKost.getByLabel("Name", { exact: true }).fill("Dozentur");
  await neueKost.getByRole("button", { name: "Kostenstelle anlegen" }).click();
  await expect(kosten.getByText("KOST1 · LEHRE")).toBeVisible();
  await pickOption(neueKost.getByRole("combobox", { name: "DATEV-Feld" }), "KOST2");
  await expect(betriebFeld).toHaveCount(0);
  expect(await axeVerstoesse(page)).toEqual([]);

  // Buchungen mit KOST1 gibt es in Stufe 1 nur aus Belegpositionen; der Test legt sie in der Datenbank an
  const sql = testClient(databaseUrlFuer("betriebe"), { max: 1 });
  try {
    const [firma] = await sql<{ kontenrahmen: "SKR03" | "SKR04" }[]>`select kontenrahmen from company`;
    const kontenrahmen = firma!.kontenrahmen;
    const konten = kontenrahmen === "SKR03" ? { erloes: "8400", aufwand: "4930", bank: "1200" } : { erloes: "4400", aufwand: "6815", bank: "1800" };
    const datum = `${currentYear()}-02-10`;
    // Eine Buchung entsteht mit ihren Zeilen in einer Transaktion und wird dort festgeschrieben
    const buchen = (text: string, konto: string, betrag: number, kost?: string) =>
      sql.begin(async (tx) => {
        const [e] = await tx<{ id: string }[]>`insert into journal_entries (date, description, source_type, source_id, kontenrahmen)
          values (${datum}, ${text}, 'manuell', gen_random_uuid(), ${kontenrahmen}) returning id`;
        const ertrag = konto === konten.erloes;
        await tx`insert into journal_lines (entry_id, account, debit, credit, kost1) values
          (${e!.id}, ${konten.bank}, ${ertrag ? betrag : 0}, ${ertrag ? 0 : betrag}, null),
          (${e!.id}, ${konto}, ${ertrag ? 0 : betrag}, ${ertrag ? betrag : 0}, ${kost ?? null})`;
        await tx`update journal_entries set locked_at = now() where id = ${e!.id}`;
      });
    await buchen("Einspeisung", konten.erloes, 50_000, "PV1");
    await buchen("Honorar", konten.erloes, 20_000, "LEHRE");
    await buchen("Kontoführung", konten.aufwand, 1_500);
  } finally {
    await sql.end();
  }

  await gehe(page, "/auswertungen");
  await page.getByRole("link", { name: "Betriebe", exact: true }).click();
  const tabelle = page.getByRole("region", { name: "Ertrag und Aufwand je Betrieb" });
  await expect(tabelle.getByRole("row", { name: /Hauptbetrieb.*500,00 €/ })).toBeVisible();
  await expect(tabelle.getByRole("row", { name: /Lehrtätigkeit.*200,00 €/ })).toBeVisible();
  await expect(tabelle.getByRole("row", { name: /Ohne KOST1.*Gehört zu.*15,00 €/ })).toBeVisible();
  await expect(tabelle.getByRole("row", { name: /Gesamtergebnis.*700,00 €.*15,00 €.*685,00 €/ })).toBeVisible();
  await tabelle.getByRole("link", { name: "Lehrtätigkeit", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Buchungen · Lehrtätigkeit" })).toBeVisible();
  await expect(page.getByRole("table").last()).toContainText("Honorar");
  expect(await axeVerstoesse(page)).toEqual([]);
  const adresse = page.url();

  // Ausschalten blendet nur aus: Zuordnungen bleiben, ein gespeicherter Berichtslink führt zur Übersicht
  await gehe(page, "/einstellungen?bereich=konten");
  await betriebe.getByRole("checkbox", { name: "Mehrere Betriebe erfassen" }).uncheck();
  await expect(betriebe.getByText("Mehrere Betriebe ausgeschaltet.")).toBeVisible();
  await expect(neueKost.getByRole("combobox", { name: "Betrieb" })).toHaveCount(0);
  await gehe(page, adresse);
  await expect(page.getByRole("heading", { name: /^Auswertungen / })).toBeVisible();
  await expect(page.getByRole("link", { name: "Betriebe", exact: true })).toHaveCount(0);
  expect(pageErrors).toEqual([]);
  await page.close();
});

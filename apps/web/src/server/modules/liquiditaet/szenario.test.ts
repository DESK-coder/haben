import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";
import { ACTOR, dkbCsv, firma, kunde } from "./test-liquiditaet.ts";

/*
 * Szenario „Kunde zahlt N Tage später“ (#2539) gegen Postgres: Die Forderung wandert, bei Istversteuerung mit ihr die
 * Umsatzsteuer in den Zeitraum des neuen Termins, bei Sollversteuerung nicht. Die Vorschau daneben bleibt ohne Szenario.
 */

describe.skipIf(!testDatabaseUrl)("Liquiditätsvorschau: Szenario (Postgres)", () => {
  let sql: postgres.Sql;
  let bank: typeof import("../bank/index.ts");
  let invoices: typeof import("../rechnungen/index.ts");
  let contacts: typeof import("../stammdaten/contacts.ts");
  let liquiditaet: typeof import("./index.ts");

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("../bank/index.ts");
    invoices = await import("../rechnungen/index.ts");
    contacts = await import("../stammdaten/contacts.ts");
    liquiditaet = await import("./index.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  /** 1.190 € brutto, Leistung und Rechnung am 16.11., fällig am 30.11.2026 */
  async function rechnung(contactId: string) {
    const draft = await invoices.createDraft(ACTOR, {
      contactId,
      issueDate: "2026-11-16",
      serviceFrom: null,
      serviceTo: null,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      lines: [{ description: "Beratung", quantity: 1000, unit: "Std." as const, unitPrice: 100_000, taxRate: 1900 as const }],
    });
    return invoices.finalizeInvoice(ACTOR, draft.id, kleinunternehmerStand);
  }

  const kurz = (v: import("@haben/core").Vorschau) =>
    v.zeitraeume
      .flatMap((z) => z.posten)
      .filter((p) => p.quelle.art === "rechnung" || p.quelle.art === "umsatzsteuer")
      .map((p) => [p.quelle.art, p.datum, p.richtung, p.betrag, p.text.startsWith("Umsatzsteuer") ? p.text : ""]);

  it.each([
    ["SKR03", "ist", "2027-02-10", "Umsatzsteuer Januar 2027"],
    ["SKR04", "soll", "2026-12-10", "Umsatzsteuer November 2026"],
  ] as const)("zahlt 45 Tage später (%s, %s): Umsatzsteuer am %s", async (kontenrahmen, versteuerung, ustAm, ustText) => {
    await firma(sql, { kontenrahmen, versteuerung });
    await sql`insert into vat_frequencies (year, from_month, frequency) values (2026, 1, 'monatlich'), (2027, 1, 'monatlich')`;
    await bank.importStatement(ACTOR, dkbCsv([["02.11.26", "Laden", "Start", "1.000,00"]]), null);
    const contactId = await kunde(contacts);
    await rechnung(contactId);

    const ohne = await liquiditaet.liquiditaetsvorschau("2026-11-20", "6m");
    const mit = await liquiditaet.liquiditaetsvorschau("2026-11-20", "6m", { szenario: { kunde: contactId, tage: 45 } });
    expect(ohne.szenario).toBeNull();
    expect(mit.vorschau).toEqual(ohne.vorschau);
    expect(mit.kunden).toEqual([{ id: contactId, name: "Nordwerk Software GmbH" }]);

    expect(kurz(mit.vorschau)).toEqual([
      ["rechnung", "2026-11-30", "ein", 119_000, ""],
      ["umsatzsteuer", "2026-12-10", "aus", 19_000, "Umsatzsteuer November 2026"],
    ]);
    // 30.11. + 45 Tage = Donnerstag, 14.01.2027
    expect(kurz(mit.szenario!.vorschau).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      ["rechnung", "2027-01-14", "ein", 119_000, ""],
      ["umsatzsteuer", ustAm, "aus", 19_000, ustText],
    ]);
    expect(mit.szenario!.vorschau.ende).toBe(ohne.vorschau.ende);
    expect(mit.szenario!.nachDemEnde).toEqual({ anzahl: 0, betrag: 0 });

    // Vier Wochen enden am 17.12.2026: Der Eingang fällt heraus, und die Vorschau nennt ihn
    const kurzfristig = await liquiditaet.liquiditaetsvorschau("2026-11-20", "4w", { szenario: { kunde: contactId, tage: 45 } });
    expect(kurzfristig.szenario!.nachDemEnde).toEqual({ anzahl: 1, betrag: 119_000 });
  });
});

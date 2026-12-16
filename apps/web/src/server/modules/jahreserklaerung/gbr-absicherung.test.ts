import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { UserError } from "../../errors.ts";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

const actor = "test-user";

/*
 * GbR (#2540): Absicherungen aus dem unabhängigen Review. Jeder Fall wird rot, wenn die genannte Bedingung fehlt: die Sperre
 * je Buchung beim Zuordnen, die Bedingungen von stornoJahreOhneZuordnung, die Ablehnung eines Gesellschafters ohne Privatkonto.
 */
describe.skipIf(!testDatabaseUrl)("GbR: Zuordnung gleichzeitig, Storno-Hinweis und Ablehnungen (Postgres)", () => {
  let sql: postgres.Sql;
  let stammdaten: typeof import("../stammdaten/index.ts");
  let jahreserklaerung: typeof import("./index.ts");
  let buchhaltung: typeof import("../buchhaltung/index.ts");
  let zuordnung: typeof import("./gbr-zuordnung.ts");
  let documents: typeof import("../belege/documents.ts");
  let cancellation: typeof import("../belege/cancellation.ts");
  let docSeq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    stammdaten = await import("../stammdaten/index.ts");
    jahreserklaerung = await import("./index.ts");
    buchhaltung = await import("../buchhaltung/index.ts");
    zuordnung = await import("./gbr-zuordnung.ts");
    documents = await import("../belege/documents.ts");
    cancellation = await import("../belege/cancellation.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate gbr_assignments, cash_entries, allocations, document_cancellations, journal_lines, journal_entries, document_amounts, documents,
      annual_submissions, gbr_capital_openings, gbr_shares, gbr_partners, company cascade`;
  });

  async function firma(kontenrahmen: "SKR03" | "SKR04" = "SKR03", versteuerung: "ist" | "soll" = "ist") {
    await sql`insert into company (id, name, strasse, plz, ort, steuernummer, bundesland, rechtsform, kontenrahmen, versteuerung)
      values (1, 'Testgesellschaft GbR', 'Musterstraße 1', '93047', 'Regensburg', '198/113/10010', 'BY', 'gbr', ${kontenrahmen}, ${versteuerung})`;
    await stammdaten.saveGbrPartner(actor, { number: 1, name: "Testperson A" });
    await stammdaten.saveGbrPartner(actor, { number: 2, name: "Testperson B" });
  }

  const entnahme = (brutto: number, date = "2025-05-02", partnerNumber?: number, privat = "1800", erloes = "8400") =>
    buchhaltung.createManualEntry(
      actor,
      {
        date,
        description: "Privat",
        lines: [
          { account: privat, debit: brutto, credit: 0 },
          { account: erloes, debit: 0, credit: brutto, taxCode: "USt19" },
        ],
        partnerNumber,
      },
      "2026-01-15",
    );

  const protokoll = (entryId: string) =>
    sql`select version, partner_number, previous_partner_number from gbr_assignments where journal_entry_id = ${entryId} order by version`;

  it("zwei gleichzeitige Zuordnungen derselben Buchung ergeben eine lückenlose Kette, nie einen Datenbankfehler", async () => {
    await firma();
    for (let i = 0; i < 6; i++) {
      const id = await entnahme(1_190 + i);
      const ergebnis = await Promise.allSettled([
        jahreserklaerung.assignGbrPartner(actor, { entryId: id, partnerNumber: 1 }),
        jahreserklaerung.assignGbrPartner(actor, { entryId: id, partnerNumber: 2 }),
      ]);
      expect(ergebnis.map((e) => e.status)).toEqual(["fulfilled", "fulfilled"]);
      const zeilen = await protokoll(id);
      expect(zeilen.map((z) => z.version)).toEqual([1, 2]);
      expect(zeilen[0]?.previous_partner_number).toBeNull();
      expect(zeilen[1]?.previous_partner_number).toBe(zeilen[0]?.partner_number);
      expect(new Set(zeilen.map((z) => z.partner_number))).toEqual(new Set([1, 2]));
    }
    // Zweimal derselbe Gesellschafter: eine Zuordnung, die andere mit der deutschen Meldung abgelehnt
    for (let i = 0; i < 6; i++) {
      const id = await entnahme(2_380 + i);
      const ergebnis = await Promise.allSettled([
        jahreserklaerung.assignGbrPartner(actor, { entryId: id, partnerNumber: 2 }),
        jahreserklaerung.assignGbrPartner(actor, { entryId: id, partnerNumber: 2 }),
      ]);
      const abgelehnt = ergebnis.filter((e) => e.status === "rejected");
      expect(abgelehnt).toHaveLength(1);
      const grund = abgelehnt[0]!.reason as Error;
      expect(grund).toBeInstanceOf(UserError);
      expect(grund.message).toBe("Die Buchung ist diesem Gesellschafter schon zugeordnet.");
      expect(await protokoll(id)).toEqual([{ version: 1, partner_number: 2, previous_partner_number: null }]);
    }
  }, 120_000);

  it("der Storno einer inzwischen zugeordneten Buchung aus dem Vorjahr steht nicht mehr als „dort zuordnen“ da", async () => {
    await firma();
    const id = await entnahme(11_900, "2025-12-20");
    await sql`insert into annual_submissions (form, year, kind, ok, code, message, figures, request_xml, response_xml, server_response_xml)
      values ('euer', 2025, 'send', true, 0, 'Testübermittlung', '{"unveraendert": true}'::jsonb, '<x/>', '<x/>', '<x/>')`;
    await buchhaltung.reverseManualEntry(actor, id, undefined, "2026-01-10");
    // Eine zweite Entnahme 2026 bleibt ohne Gesellschafter: Das Jahr steht weiter in der Liste des Kapitalkontos
    await entnahme(4_760, "2026-01-12");
    expect(await zuordnung.stornoJahreOhneZuordnung(2026)).toEqual([2025]);
    await jahreserklaerung.assignGbrPartner(actor, { entryId: id, partnerNumber: 1 });
    expect(await zuordnung.stornoJahreOhneZuordnung(2026)).toEqual([]);
    expect((await jahreserklaerung.gbrKapitalkonten(2026)).ohneZuordnung).toEqual([{ year: 2026, einlagen: 0, entnahmen: 4_760, stornoAus: [] }]);
  }, 60_000);

  it("ein Storno im selben Jahr wie seine Buchung nennt kein Jahr zum Zuordnen", async () => {
    await firma();
    const id = await entnahme(11_900, "2025-05-02");
    await buchhaltung.reverseManualEntry(actor, id, undefined, "2025-05-10");
    await entnahme(4_760, "2025-06-03");
    expect(await zuordnung.stornoJahreOhneZuordnung(2025)).toEqual([]);
    expect((await jahreserklaerung.gbrKapitalkonten(2025, 0)).ohneZuordnung).toEqual([{ year: 2025, einlagen: 0, entnahmen: 4_760, stornoAus: [] }]);
  }, 60_000);

  for (const [kontenrahmen, versteuerung, aufwand, erloes] of [
    ["SKR03", "ist", "4930", "8400"],
    ["SKR04", "soll", "6815", "4400"],
  ] as const) {
    it(`manuelle Buchung ohne Privatkonto lehnt in der GbR einen Gesellschafter ab (${kontenrahmen}, ${versteuerung})`, async () => {
      await firma(kontenrahmen, versteuerung);
      const ohnePrivat = (partnerNumber?: number) =>
        buchhaltung.createManualEntry(
          actor,
          {
            date: "2025-05-02",
            description: "Umbuchung ohne Privatkonto",
            lines: [
              { account: aufwand, debit: 7_140, credit: 0 },
              { account: erloes, debit: 0, credit: 7_140, taxCode: "USt19" },
            ],
            partnerNumber,
          },
          "2026-01-15",
        );
      await expect(ohnePrivat(2)).rejects.toThrow("Die Gesellschafterauswahl gilt für Einlagen und Entnahmen einer GbR.");
      expect(await sql`select id from journal_entries`).toHaveLength(0);
      await expect(ohnePrivat()).resolves.toBeTypeOf("string");
      expect(await sql`select gbr_partner_number from journal_entries`).toEqual([{ gbr_partner_number: null }]);
    }, 60_000);
  }

  async function belegPrivat() {
    docSeq++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, docSeq % 256, Math.floor(docSeq / 256), 49]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `r${docSeq}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Bürobedarf Muster",
        supplierUstId: "",
        invoiceNumber: `R${docSeq}`,
        documentDate: "2025-03-10",
        dueDate: null,
        category: "sonstiges",
        payment: "privat",
        note: "",
        privateShare: 0,
        reverseCharge: null,
        amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
        positions: [],
      } as never),
    );
    return id;
  }

  for (const [kontenrahmen, versteuerung] of [
    ["SKR03", "soll"],
    ["SKR04", "ist"],
  ] as const) {
    it(`Belegstorno nach nachträglicher Zuordnung eines privat bezahlten Belegs gleicht beim Gesellschafter aus (${kontenrahmen}, ${versteuerung})`, async () => {
      await firma(kontenrahmen, versteuerung);
      const id = await belegPrivat();
      await documents.bookDocument(actor, id);
      const [liste] = await jahreserklaerung.gbrOhneZuordnung(2025);
      expect(liste).toMatchObject({ einlagen: 11_900, entnahmen: 0, partnerNumber: null });
      await jahreserklaerung.assignGbrPartner(actor, { entryId: liste!.entryId, partnerNumber: 2 });
      expect((await jahreserklaerung.gbrReport(2025, 0)).rows[1]).toMatchObject({ number: 2, einlagen: 11_900 });
      await cancellation.cancelDocument(actor, id, { reason: "Falscher Beleg" } as never, "2025-03-20");
      const report = await jahreserklaerung.gbrReport(2025, 0);
      expect(report.rows).toMatchObject([
        { number: 1, einlagen: 0, entnahmen: 0 },
        { number: 2, einlagen: 0, entnahmen: 0 },
      ]);
      expect(report.ohneZuordnung).toEqual({ einlagen: 0, entnahmen: 0 });
      expect(await jahreserklaerung.gbrOhneZuordnung(2025)).toEqual([]);
    }, 60_000);
  }

  it("Verlust mit ungeradem Cent wird vollständig verteilt und ins Kapitalkonto übernommen (Vorzeichen)", async () => {
    await firma();
    await stammdaten.saveGbrShares(actor, 2025, [
      { partnerNumber: 1, weight: 1 },
      { partnerNumber: 2, weight: 2 },
    ]);
    await jahreserklaerung.saveGbrCapitalOpenings(actor, 2025, [
      { partnerNumber: 1, amount: 10_000 },
      { partnerNumber: 2, amount: -5_000 },
    ]);
    await entnahme(3_000, "2025-05-02", 2);
    const kapital = await jahreserklaerung.gbrKapitalkonten(2025, -1_000);
    expect(kapital.konten).toMatchObject([
      { number: 1, anfang: 10_000, gewinnanteil: -333, einlagen: 0, entnahmen: 0, ende: 9_667 },
      { number: 2, anfang: -5_000, gewinnanteil: -667, einlagen: 0, entnahmen: 3_000, ende: -8_667 },
    ]);
  }, 60_000);
});

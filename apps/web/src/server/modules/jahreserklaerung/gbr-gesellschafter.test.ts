import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

const actor = "test-user";

/*
 * Gesellschafter an Buchungen (#2540): Ein privat bezahlter Beleg, ein Privatanteil und eine manuelle Buchung auf ein
 * Privatkonto landen beim gewählten Gesellschafter in der Feststellung; ein Storno folgt ihm.
 */
describe.skipIf(!testDatabaseUrl)("GbR: Gesellschafter an Beleg und manueller Buchung (Postgres)", () => {
  let sql: postgres.Sql;
  let stammdaten: typeof import("../stammdaten/index.ts");
  let jahreserklaerung: typeof import("./index.ts");
  let buchhaltung: typeof import("../buchhaltung/index.ts");
  let documents: typeof import("../belege/documents.ts");
  let cancellation: typeof import("../belege/cancellation.ts");
  let docSeq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    stammdaten = await import("../stammdaten/index.ts");
    jahreserklaerung = await import("./index.ts");
    buchhaltung = await import("../buchhaltung/index.ts");
    documents = await import("../belege/documents.ts");
    cancellation = await import("../belege/cancellation.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate cash_entries, allocations, document_cancellations, journal_lines, journal_entries, document_amounts, documents,
      annual_submissions, gbr_shares, gbr_partners, company cascade`;
  });

  async function firma(kontenrahmen: "SKR03" | "SKR04", versteuerung: "ist" | "soll", rechtsform: "gbr" | "einzelunternehmen" = "gbr") {
    await sql`insert into company (id, name, strasse, plz, ort, steuernummer, bundesland, rechtsform, kontenrahmen, versteuerung)
      values (1, 'Testgesellschaft GbR', 'Musterstraße 1', '93047', 'Regensburg', '198/113/10010', 'BY', ${rechtsform}, ${kontenrahmen}, ${versteuerung})`;
    if (rechtsform !== "gbr") return;
    await stammdaten.saveGbrPartner(actor, { number: 1, name: "Testperson A" });
    await stammdaten.saveGbrPartner(actor, { number: 2, name: "Testperson B" });
  }

  /** Beleg über 119 € brutto (100 € netto, 19 %), optional mit einem Privatanteil von 20 € netto */
  async function beleg(payment: "bank" | "privat", privatanteil = false) {
    docSeq++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, docSeq % 256, Math.floor(docSeq / 256), 47]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `g${docSeq}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Bürobedarf Muster",
        supplierUstId: "",
        invoiceNumber: `G${docSeq}`,
        documentDate: "2025-03-10",
        dueDate: null,
        category: "sonstiges",
        payment,
        note: "",
        privateShare: 0,
        reverseCharge: null,
        amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
        positions: privatanteil
          ? [
              { category: "sonstiges", taxRate: 1900, net: 8_000 },
              { category: "privatentnahme", taxRate: 1900, net: 2_000 },
            ]
          : [],
      } as never),
    );
    return id;
  }

  const zeile = async (year: number, gewinn = 0) => (await jahreserklaerung.gbrReport(year, gewinn)).rows;

  /** Entnahme mit Umsatzsteuer gegen Erlös (unentgeltliche Wertabgabe), brutto auf dem Privatkonto */
  const entnahme = (privat: string, erloes: string, brutto: number, partnerNumber?: number) =>
    buchhaltung.createManualEntry(
      actor,
      {
        date: "2025-05-02",
        description: "Entnahme eines Gesellschafters",
        lines: [
          { account: privat, debit: brutto, credit: 0 },
          { account: erloes, debit: 0, credit: brutto, taxCode: "USt19" },
        ],
        partnerNumber,
      },
      "2026-01-15",
    );

  for (const [kontenrahmen, versteuerung, privat, erloes] of [
    ["SKR03", "ist", "1800", "8400"],
    ["SKR04", "soll", "2100", "4400"],
  ] as const) {
    it(`privat bezahlter Beleg: Einlage beim gewählten Gesellschafter, Storno folgt (${kontenrahmen}, ${versteuerung})`, async () => {
      await firma(kontenrahmen, versteuerung);
      const id = await beleg("privat");
      await documents.bookDocument(actor, id, { gbrPartnerNumber: 2 });
      expect(await zeile(2025)).toMatchObject([
        { number: 1, einlagen: 0, entnahmen: 0 },
        { number: 2, einlagen: 11_900, entnahmen: 0 },
      ]);
      await cancellation.cancelDocument(actor, id, { reason: "Falscher Beleg" } as never, "2025-03-20");
      const report = await jahreserklaerung.gbrReport(2025, 0);
      expect(report.rows).toMatchObject([
        { number: 1, einlagen: 0 },
        { number: 2, einlagen: 0 },
      ]);
      expect(report.ohneZuordnung).toEqual({ einlagen: 0, entnahmen: 0 });
    }, 60_000);

    it(`Privatanteil eines über die Bank bezahlten Belegs: Entnahme beim gewählten Gesellschafter (${kontenrahmen}, ${versteuerung})`, async () => {
      await firma(kontenrahmen, versteuerung);
      const id = await beleg("bank", true);
      await documents.bookDocument(actor, id, { gbrPartnerNumber: 1 });
      const [a, b] = await zeile(2025);
      // Die Entnahme steht brutto auf dem Entnahmekonto (20 € netto + 19 %)
      expect(a).toMatchObject({ number: 1, einlagen: 0, entnahmen: 2_380 });
      expect(b).toMatchObject({ number: 2, einlagen: 0, entnahmen: 0 });
    }, 60_000);

    it(`Beleg ohne Gesellschafter bleibt ohne Zuordnung; einer ohne Privatzeile lehnt die Wahl ab (${kontenrahmen})`, async () => {
      await firma(kontenrahmen, versteuerung);
      const privat = await beleg("privat");
      await documents.bookDocument(actor, privat);
      expect((await jahreserklaerung.gbrReport(2025, 0)).ohneZuordnung).toEqual({ einlagen: 11_900, entnahmen: 0 });
      const bank = await beleg("bank");
      await expect(documents.bookDocument(actor, bank, { gbrPartnerNumber: 1 })).rejects.toThrow(
        "Die Gesellschafterauswahl gilt für Einlagen und Entnahmen einer GbR.",
      );
      await expect(documents.bookDocument(actor, await beleg("privat"), { gbrPartnerNumber: 7 })).rejects.toThrow("Gesellschafter nicht gefunden.");
    }, 60_000);

    it(`manuelle Buchung auf ein Privatkonto: beim gewählten Gesellschafter, Storno folgt (${kontenrahmen}, ${versteuerung})`, async () => {
      await firma(kontenrahmen, versteuerung);
      const id = await entnahme(privat, erloes, 11_900, 1);
      expect(await zeile(2025)).toMatchObject([
        { number: 1, entnahmen: 11_900 },
        { number: 2, entnahmen: 0 },
      ]);
      await buchhaltung.reverseManualEntry(actor, id, undefined, "2025-05-10");
      expect(await zeile(2025)).toMatchObject([
        { number: 1, entnahmen: 0 },
        { number: 2, entnahmen: 0 },
      ]);
    }, 60_000);

    it(`manuelle Buchung: Gesellschafter nur in der GbR, sonst abgelehnt (${kontenrahmen})`, async () => {
      await firma(kontenrahmen, versteuerung, "einzelunternehmen");
      await expect(entnahme(privat, erloes, 1_190, 1)).rejects.toThrow("Die Gesellschafterauswahl gilt für Einlagen und Entnahmen einer GbR.");
      await expect(entnahme(privat, erloes, 1_190)).resolves.toBeTypeOf("string");
    }, 60_000);
  }

  /** Cloud-Dienst aus der EU nach § 13b, Leistung im Oktober, Rechnung vom 3. November, privat bezahlt (wie belegzahlung.test.ts) */
  async function belegNach13b() {
    docSeq++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, docSeq % 256, Math.floor(docSeq / 256), 48]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `rc${docSeq}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Beispiel Cloud Ltd.",
        supplierUstId: "",
        invoiceNumber: `RC${docSeq}`,
        documentDate: "2025-11-03",
        dueDate: null,
        serviceFrom: "2025-10-01",
        serviceTo: "2025-10-31",
        category: "software",
        payment: "privat",
        note: "",
        reverseCharge: "eu",
        currency: "EUR",
        exchangeRate: null,
        amounts: [{ taxRate: 1900, net: 100_000, tax: 0 }],
      } as never),
    );
    return id;
  }

  it("getrennt gebuchte Zahlung (#2147): der Gesellschafter steht an der Zahlung zum Belegdatum, nicht am Beleg; Storno folgt", async () => {
    await firma("SKR04", "soll");
    const id = await belegNach13b();
    await documents.bookDocument(actor, id, { gbrPartnerNumber: 2 });
    const gesellschafter = () => sql`select source_type, date::text as date, gbr_partner_number from journal_entries
      where source_id = ${id} and reverses_id is null order by date, source_type`;
    expect(await gesellschafter()).toEqual([
      { source_type: "document", date: "2025-10-31", gbr_partner_number: null },
      { source_type: "belegzahlung", date: "2025-11-03", gbr_partner_number: 2 },
    ]);
    expect((await zeile(2025))[1]).toMatchObject({ number: 2, einlagen: 100_000 });
    expect((await jahreserklaerung.gbrReport(2025, 0)).ohneZuordnung).toEqual({ einlagen: 0, entnahmen: 0 });
    await cancellation.cancelDocument(actor, id, { reason: "Falscher Beleg" } as never, "2025-11-20");
    expect((await zeile(2025))[1]).toMatchObject({ number: 2, einlagen: 0 });
    expect((await jahreserklaerung.gbrReport(2025, 0)).ohneZuordnung).toEqual({ einlagen: 0, entnahmen: 0 });
  }, 60_000);

  it("Beleg: Gesellschafter außerhalb der GbR abgelehnt", async () => {
    await firma("SKR03", "ist", "einzelunternehmen");
    await expect(documents.bookDocument(actor, await beleg("privat"), { gbrPartnerNumber: 1 })).rejects.toThrow(
      "Die Gesellschafterauswahl gilt für Einlagen und Entnahmen einer GbR.",
    );
  }, 60_000);
});

import type { Kontenrahmen } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * § 13b UStG und innergemeinschaftlicher Erwerb: Der Lieferant bekommt nur das Netto, die Steuer geht mit der Voranmeldung
 * ans Finanzamt. Die Anlage EÜR führt sie dort (Anleitung 2026, Zeilen 58 und 59), nicht beim Arbeitszimmer, auch wenn sie
 * nicht als Vorsteuer abziehbar ist. Das Blatt trägt denselben Betrag und nennt die Steuer in „USt betr.“.
 */
describe.skipIf(!testDatabaseUrl)("Jahresaufstellung Arbeitszimmer: selbst geschuldete Steuer (Postgres)", () => {
  let bank: typeof import("../bank/index.ts");
  let documents: typeof import("../belege/documents.ts");
  let annual: typeof import("./annual.ts");
  let aufstellung: typeof import("./arbeitszimmer-aufstellung.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let nr = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("../bank/index.ts");
    documents = await import("../belege/documents.ts");
    annual = await import("./annual.ts");
    aufstellung = await import("./arbeitszimmer-aufstellung.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(
      sql,
    )`truncate document_settlements, document_cancellations, write_offs, vat_returns, allocations, cash_entries, bank_transactions, bank_imports,
      bank_accounts, journal_lines, journal_entries, document_splits, document_amounts, documents, recurring_documents, pauschalen, year_closings, company cascade`;
  });

  async function firma({ kr, soll = false, klein = false }: { kr: Kontenrahmen; soll?: boolean; klein?: boolean }) {
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen, kleinunternehmer, rechtsform)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', ${soll ? "soll" : "ist"}, ${kr}, ${klein}, 'einzelunternehmen')`;
  }

  /** Kennungen lassen sich nicht löschen, die zweite Verwendung nimmt deshalb die vorhandene */
  async function kostenstelle(code: string): Promise<string> {
    const { createCostCenter } = await import("../kostenstellen/index.ts");
    const [vorhanden] = await sql<{ id: string }[]>`select id from cost_centers where dimension = 'kost1' and code = ${code}`;
    return vorhanden?.id ?? createCostCenter(actor, { dimension: "kost1", code, name: code });
  }

  interface Position {
    net: number;
    category?: "arbeitszimmer" | "reparatur" | "privatentnahme";
    taxRate?: 1900 | 700;
    kost1?: string;
    /** Platz der Position, aus der eine Entnahme kommt */
    parentId?: number;
  }
  interface Angaben {
    positionen: readonly Position[];
    art?: "eu" | "ig_erwerb";
    /** Abziehbare Vorsteuer in Basispunkten, `null` ist der volle Abzug */
    anteil?: number | null;
    payment?: "bank" | "privat";
    paidAt?: string;
    serviceTo?: string;
  }

  /** Gebuchter Beleg vom 10.02.2026 */
  async function beleg({ positionen, art = "eu", anteil = 0, payment = "bank", paidAt, serviceTo }: Angaben): Promise<string> {
    nr++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x5d, nr]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: "az-13b.jpg" });
    const positions: object[] = [];
    for (const { category = "arbeitszimmer", net, taxRate = 1900, kost1, parentId = null } of positionen)
      positions.push({
        category,
        net,
        ownAccountId: null,
        taxRate,
        description: "",
        parentId,
        ...(kost1 ? { kost1Id: await kostenstelle(kost1) } : {}),
      });
    const saetze = [...new Set(positionen.map((p) => p.taxRate ?? 1900))];
    await documents.updateDocument(actor, id, {
      supplierName: "Malerbetrieb Muster",
      supplierUstId: "ATU12345678",
      invoiceNumber: `AZ-${nr}`,
      documentDate: "2026-02-10",
      dueDate: null,
      category: null,
      payment,
      paidAt: paidAt ?? null,
      serviceTo: serviceTo ?? null,
      note: "",
      reverseCharge: art,
      currency: "EUR",
      exchangeRate: null,
      vorsteuerAnteil: anteil,
      amounts: saetze.map((taxRate) => {
        const net = positionen.filter((p) => (p.taxRate ?? 1900) === taxRate).reduce((s, p) => s + p.net, 0);
        return { taxRate, net, tax: Math.round((net * taxRate) / 10_000) };
      }),
      positions,
    } as unknown as Parameters<typeof documents.updateDocument>[2]);
    await documents.bookDocument(actor, id);
    return id;
  }

  /** Bezahlt `zahlung` am `datum` (JJJJ-MM-TT) über das Geschäftskonto */
  async function zahle(documentId: string, zahlung: number, datum: string) {
    const betrag = (zahlung / 100).toFixed(2).replace(".", ",");
    const tag = `${datum.slice(8)}.${datum.slice(5, 7)}.${datum.slice(2, 4)}`;
    const csv = `"Girokonto";"DE12 1203 0000 1234 5678 90"\n""\n"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n"${tag}";"${tag}";"Gebucht";"Testfirma";"Malerbetrieb Muster";"AZ";"Ausgang";"DE02100100100006820101";"-${betrag}";"";"";""\n`;
    await bank.importStatement(actor, { bytes: new TextEncoder().encode(csv), filename: "auszug.csv" }, null);
    const [umsatz] = await sql<{ id: string }[]>`select id from bank_transactions where booking_date = ${datum}`;
    await bank.allocate(actor, { kind: "document", transactionId: umsatz!.id, documentId, amount: -zahlung });
  }

  /** Die Zeilen eines Blatts als [Betr. netto, USt betr., Privat brutto, Anlage EÜR], der Aufwand wie in der EÜR, kein Hinweis zu prüfen */
  async function blatt(jahr: number, wo: "bezahlt" | "ohneZahlung" = "bezahlt") {
    const b = (await aufstellung.arbeitszimmerAufstellungJahr(jahr))!;
    const bezahlt = b.halbjahre.flatMap((h) => h.monate.flatMap((m) => m.zeilen));
    const hinweise = b.hinweise.filter((h) => h.startsWith("Abgleich mit der Anlage EÜR") || h.includes("Position des Belegs"));
    expect({ betrieblich: bezahlt.reduce((s, z) => s + z.betrieblich, 0), hinweise }).toEqual({
      betrieblich: (await annual.euerYear(jahr)).figures.arbeitszimmer ?? 0,
      hinweise: [],
    });
    const zeilen = wo === "bezahlt" ? bezahlt : b.ohneZahlung;
    return { zeilen: zeilen.map((z) => [z.netto, z.steuer, z.privat, z.betrieblich]), vorsteuer: b.zusammenfassung.vorsteuerAbziehbar };
  }

  const eine: Position[] = [{ net: 100_000 }];
  const ganz = [[100_000, 19_000, 0, 100_000]];

  it.each([
    { was: "Leistung aus der EU ohne Vorsteuerabzug", kr: "SKR03", angaben: { positionen: eine }, zeilen: ganz, vorsteuer: 0 },
    { was: "Leistung aus der EU ohne Vorsteuerabzug", kr: "SKR04", soll: true, angaben: { positionen: eine }, zeilen: ganz, vorsteuer: 0 },
    { was: "Leistung aus der EU, voller Abzug", kr: "SKR03", angaben: { positionen: eine, anteil: null }, zeilen: ganz, vorsteuer: 19_000 },
    { was: "Leistung aus der EU, halber Abzug", kr: "SKR04", angaben: { positionen: eine, anteil: 5_000 }, zeilen: ganz, vorsteuer: 9_500 },
    { was: "Leistung aus der EU, Kleinunternehmer", kr: "SKR03", klein: true, angaben: { positionen: eine, anteil: null }, zeilen: ganz, vorsteuer: 0 },
    {
      was: "19 % und 7 % mit demselben Netto",
      kr: "SKR04",
      angaben: { positionen: [{ net: 50_000 }, { net: 50_000, taxRate: 700 }] },
      zeilen: [
        [50_000, 9_500, 0, 50_000],
        [50_000, 3_500, 0, 50_000],
      ],
      vorsteuer: 0,
    },
    { was: "innergemeinschaftlicher Erwerb ohne Abzug", kr: "SKR03", angaben: { positionen: eine, art: "ig_erwerb" }, zeilen: ganz, vorsteuer: 0 },
    {
      was: "innergemeinschaftlicher Erwerb zu 7 %, halber Abzug",
      kr: "SKR04",
      angaben: { positionen: [{ net: 100_000, taxRate: 700 }], art: "ig_erwerb", anteil: 5_000 },
      zeilen: [[100_000, 7_000, 0, 100_000]],
      vorsteuer: 3_500,
    },
    {
      was: "zwei Kostenstellen",
      kr: "SKR03",
      angaben: {
        positionen: [
          { net: 60_000, kost1: "A" },
          { net: 40_000, kost1: "B" },
        ],
      },
      zeilen: [
        [60_000, 11_400, 0, 60_000],
        [40_000, 7_600, 0, 40_000],
      ],
      vorsteuer: 0,
    },
    {
      // Neben einer zweiten Kategorie bucht das Journal beide Sätze der Kostenstelle A in einer Zeile
      was: "19 % und 7 % auf zwei Kostenstellen neben einer Reparatur",
      kr: "SKR04",
      angaben: {
        positionen: [
          { net: 40_000, kost1: "A" },
          { net: 10_000, taxRate: 700, kost1: "A" },
          { net: 20_000, kost1: "B" },
          { net: 30_000, category: "reparatur" },
        ],
      },
      zeilen: [
        [50_000, 8_300, 0, 50_000],
        [20_000, 3_800, 0, 20_000],
      ],
      vorsteuer: 0,
    },
    {
      was: "Reparatur auf demselben Beleg",
      kr: "SKR03",
      angaben: { positionen: [{ net: 60_000 }, { net: 40_000, category: "reparatur" }] },
      zeilen: [[60_000, 11_400, 0, 60_000]],
      vorsteuer: 0,
    },
    {
      was: "zur Hälfte privat",
      kr: "SKR04",
      angaben: { positionen: [{ net: 50_000 }, { net: 50_000, category: "privatentnahme", parentId: 1 }] },
      zeilen: [[50_000, 9_500, 59_500, 50_000]],
      vorsteuer: 0,
    },
    {
      was: "Leistung im Monat nach der Rechnung",
      kr: "SKR03",
      angaben: { positionen: eine, serviceTo: "2026-04-20" },
      zeilen: ganz,
      vorsteuer: 0,
    },
  ] satisfies { was: string; kr: Kontenrahmen; soll?: boolean; klein?: boolean; angaben: Angaben; zeilen: number[][]; vorsteuer: number }[])(
    "$was: Das Blatt trägt das Netto wie die Anlage EÜR, $kr",
    async ({ zeilen, vorsteuer, angaben, ...rahmen }) => {
      await firma(rahmen);
      await zahle(await beleg(angaben), 100_000, "2026-03-15");
      const b = await blatt(2026);
      expect({ ...b, zeilen: b.zeilen.sort((x, y) => y[0]! - x[0]! || y[1]! - x[1]!) }).toEqual({ zeilen, vorsteuer });
    },
    60_000,
  );

  it.each(["SKR03", "SKR04"] as const)(
    "Raten in drei Jahren: Die Blätter ergeben zusammen Netto und Steuer des Belegs, %s",
    async (kr) => {
      await firma({ kr });
      const id = await beleg({
        positionen: [
          { net: 33_333, kost1: "A" },
          { net: 33_334, kost1: "B" },
          { net: 33_333, category: "reparatur" },
        ],
        anteil: kr === "SKR03" ? 0 : 3_333,
      });
      for (const [jahr, rate] of [
        [2026, 33_401],
        [2027, 33_298],
        [2028, 33_301],
      ] as const)
        await zahle(id, rate, `${jahr}-03-15`);
      const zeilen = [...(await blatt(2026)).zeilen, ...(await blatt(2027)).zeilen, ...(await blatt(2028)).zeilen];
      expect(zeilen).toHaveLength(6);
      expect([0, 1, 3].map((spalte) => zeilen.reduce((s, z) => s + z[spalte]!, 0))).toEqual([66_667, 12_667, 66_667]);
    },
    60_000,
  );

  it.each([
    { was: "privat am Belegtag", angaben: { payment: "privat" } },
    { was: "privat an einem späteren Tag", angaben: { payment: "privat", paidAt: "2026-03-20" } },
  ] satisfies { was: string; angaben: Partial<Angaben> }[])(
    "$was bezahlt: Das Blatt trägt das Netto wie die Anlage EÜR",
    async ({ angaben }) => {
      await firma({ kr: "SKR03" });
      await beleg({ positionen: eine, ...angaben });
      expect(await blatt(2026)).toEqual({ zeilen: ganz, vorsteuer: 0 });
    },
    60_000,
  );

  it("ohne Zahlung: Der Block nennt eine Zeile mit dem Netto", async () => {
    await firma({ kr: "SKR04" });
    await beleg({ positionen: eine });
    expect(await blatt(2026, "ohneZahlung")).toEqual({ zeilen: ganz, vorsteuer: 0 });
  }, 30_000);
});

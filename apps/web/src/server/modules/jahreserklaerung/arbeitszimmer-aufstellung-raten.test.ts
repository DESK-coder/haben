import type { Kontenrahmen } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * Raten auf einen Beleg: Jede steht auf dem Blatt mit dem Betrag der Anlage EÜR, und die Blätter ergeben zusammen den Beleg.
 * Schwierig ist das, wo beide verschieden runden: Mehrere Kostenstellen sind mehrere Journalzeilen, die EÜR rundet sie als
 * eine; gleichartige Positionen ohne vollen Vorsteuerabzug sind eine Journalzeile, die EÜR rundet dort je Position.
 */
describe.skipIf(!testDatabaseUrl)("Jahresaufstellung Arbeitszimmer: Raten auf den Cent wie die EÜR (Postgres)", () => {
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

  async function firma(kontenrahmen: Kontenrahmen) {
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen, kleinunternehmer, rechtsform)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', 'ist', ${kontenrahmen}, false, 'einzelunternehmen')`;
  }

  /** Kennungen lassen sich nicht löschen, die zweite Verwendung nimmt deshalb die vorhandene */
  async function kostenstelle(code: string): Promise<string> {
    const { createCostCenter } = await import("../kostenstellen/index.ts");
    const [vorhanden] = await sql<{ id: string }[]>`select id from cost_centers where dimension = 'kost1' and code = ${code}`;
    return vorhanden?.id ?? createCostCenter(actor, { dimension: "kost1", code, name: code });
  }

  interface Position {
    category: "arbeitszimmer" | "reparatur";
    net: number;
    kost1?: string;
  }
  const arbeitszimmer = (...netto: number[]): Position[] => netto.map((net) => ({ category: "arbeitszimmer", net }));
  /** Jeder Betrag auf einer eigenen KOST1 (A, B, …) */
  const jeKostenstelle = (netto: readonly number[]) => arbeitszimmer(...netto).map((p, i) => ({ ...p, kost1: String.fromCharCode(65 + i) }));
  const reparatur = (net: number): Position => ({ category: "reparatur", net });

  /** Gebuchter Beleg zu 19 % auf Ziel; `vorsteuerAnteil` in Basispunkten, `null` ist der volle Abzug */
  async function beleg(positionen: readonly Position[], documentDate: string, vorsteuerAnteil: number | null = null): Promise<string> {
    nr++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x5c, nr]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: "az-raten.jpg" });
    const netto = positionen.reduce((s, p) => s + p.net, 0);
    const positions: object[] = [];
    for (const { category, net, kost1 } of positionen)
      positions.push({
        category,
        net,
        ownAccountId: null,
        taxRate: 1900,
        description: "",
        parentId: null,
        ...(kost1 ? { kost1Id: await kostenstelle(kost1) } : {}),
      });
    await documents.updateDocument(actor, id, {
      supplierName: "Malerbetrieb Muster",
      supplierUstId: "",
      invoiceNumber: `AZ-${nr}`,
      documentDate,
      dueDate: null,
      category: null,
      payment: "bank",
      paidAt: null,
      note: "",
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      vorsteuerAnteil,
      amounts: [{ taxRate: 1900, net: netto, tax: Math.round((netto * 19) / 100) }],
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

  /** Das Blatt eines Jahres: Summen der Spalten; der Aufwand muss der Anlage EÜR entsprechen, ohne Abgleich-Hinweis */
  async function blatt(jahr: number) {
    const b = (await aufstellung.arbeitszimmerAufstellungJahr(jahr))!;
    const zeilen = b.halbjahre.flatMap((h) => h.monate.flatMap((m) => m.zeilen));
    const summe = (spalte: "betrieblich" | "netto" | "steuer") => zeilen.reduce((s, z) => s + z[spalte], 0);
    const hinweise = b.hinweise.filter((h) => h.startsWith("Abgleich mit der Anlage EÜR"));
    expect({ betrieblich: summe("betrieblich"), hinweise }).toEqual({ betrieblich: (await annual.euerYear(jahr)).figures.arbeitszimmer, hinweise: [] });
    return {
      zeilen: zeilen.length,
      netto: summe("netto"),
      steuer: summe("steuer"),
      betrieblich: summe("betrieblich"),
      vorsteuer: b.zusammenfassung.vorsteuerAbziehbar,
    };
  }

  const jeRahmen = <T extends object>(faelle: readonly T[]) => (["SKR03", "SKR04"] as const).flatMap((kr) => faelle.map((fall) => ({ kr, ...fall })));

  it.each(
    jeRahmen([
      { az: [6_000, 4_000], rep: 7_000, zahlung: 5_002 },
      { az: [10_000, 10_000], rep: 10_000, zahlung: 5_003 },
    ]),
  )(
    "Arbeitszimmer $az auf zwei Kostenstellen, Reparatur $rep, bezahlt $zahlung, $kr",
    async ({ kr, az, rep, zahlung }) => {
      await firma(kr);
      await zahle(await beleg([...jeKostenstelle(az), reparatur(rep)], "2026-02-10"), zahlung, "2026-03-15");
      await blatt(2026);
    },
    30_000,
  );

  // Arbeitszimmer 147,29 € netto, darauf 27,98 € Umsatzsteuer: Beginnt das Blatt nicht dort, wo das vorige aufgehört hat,
  // sind es über die drei Jahre 27,97 €
  it.each(jeRahmen([{}]))(
    "drei Kostenstellen, drei Raten in drei Jahren: Die Blätter ergeben zusammen den Beleg, auch die Umsatzsteuer, $kr",
    async ({ kr }) => {
      await firma(kr);
      const id = await beleg([...jeKostenstelle([3_943, 6_450, 4_336]), reparatur(9_115)], "2025-02-10");
      await zahle(id, 6_794, "2025-03-15");
      await zahle(id, 6_839, "2026-03-15");
      await zahle(id, 14_741, "2027-03-15");
      const blaetter = [await blatt(2025), await blatt(2026), await blatt(2027)];
      expect(blaetter.map((b) => b.zeilen)).toEqual([3, 3, 3]);
      expect(blaetter.reduce((s, b) => s + b.netto, 0)).toBe(14_729);
      expect(blaetter.reduce((s, b) => s + b.steuer, 0)).toBe(2_798);
    },
    60_000,
  );

  // Der Unterschied zwischen Journalzeile und Positionen ist hier 3, 11 und 18 Cent
  it.each(
    jeRahmen([
      { was: "drei Monate, ohne Vorsteuerabzug", monate: 3, net: 5_274, anteil: 0, rate: 13_632 },
      { was: "zwölf Monate, ohne Vorsteuerabzug", monate: 12, net: 5_274, anteil: 0, rate: 27_753 },
      { was: "zwölf Monate, halber Vorsteuerabzug", monate: 12, net: 10_343, anteil: 5_000, rate: 91_699 },
    ]),
  )(
    "viele gleichartige Positionen: $was, erste Rate $rate, $kr",
    async ({ kr, monate, net, anteil, rate }) => {
      await firma(kr);
      await zahle(await beleg([...arbeitszimmer(...Array<number>(monate).fill(net)), reparatur(30_000)], "2026-02-10", anteil), rate, "2026-03-15");
      await blatt(2026);
    },
    60_000,
  );

  it.each(
    jeRahmen([
      { wann: "in einem Jahr", tage: ["2026-03-15", "2026-06-15", "2026-09-15"], jahre: [2026] },
      { wann: "in drei Jahren", tage: ["2026-03-15", "2027-06-15", "2028-09-15"], jahre: [2026, 2027, 2028] },
    ]),
  )(
    "viele gleichartige Positionen: drei gleiche Raten $wann ergeben zusammen den Beleg, $kr",
    async ({ kr, tage, jahre }) => {
      await firma(kr);
      // Dreimal 50,00 € und eine Reparatur über 300,00 €, ohne Vorsteuerabzug: 535,50 €, davon Arbeitszimmer 178,50 €
      const id = await beleg([...arbeitszimmer(5_000, 5_000, 5_000), reparatur(30_000)], "2026-02-10", 0);
      for (const tag of tage) await zahle(id, 17_850, tag);
      let summe = 0;
      for (const jahr of jahre) summe += (await blatt(jahr)).betrieblich;
      expect(summe).toBe(17_850);
    },
    60_000,
  );

  // Netto, Steuer und abziehbarer Teil runden je Position für sich. Abweichung einer Rate von der Buchungszeile: 58 Cent (24
  // Positionen, fünfte Rate), 24 Cent (zwölf Positionen) und 16 Cent (Rest der zwölf anderen Positionen auf dem Arbeitszimmer)
  const mal = (anzahl: number, wert: number) => Array<number>(anzahl).fill(wert);
  const gedrittelt = [2026, 2027, 2028];
  it.each(
    jeRahmen([
      {
        was: "24 Positionen, Raten in zwei Jahren",
        az: mal(24, 5_500),
        rep: [30_000],
        anteil: 3_333,
        rate: 21_420,
        jahre: [...mal(5, 2026), ...mal(4, 2027)],
      },
      { was: "24 Positionen, Raten in einem Jahr", az: mal(24, 5_500), rep: [30_000], anteil: 3_333, rate: 21_420, jahre: mal(9, 2026) },
      { was: "zwölf Positionen, halber Abzug", az: mal(12, 5_000), rep: [30_000], anteil: 5_000, rate: 35_700, jahre: gedrittelt },
      { was: "eine Position neben zwölf anderen", az: [60_000], rep: mal(12, 5_000), anteil: 0, rate: 47_600, jahre: gedrittelt },
    ]),
  )(
    "Jedes Blatt trägt den Betrag der Anlage EÜR: $was, $kr",
    async ({ kr, az, rep, anteil, rate, jahre }) => {
      await firma(kr);
      const id = await beleg([...arbeitszimmer(...az), ...rep.map(reparatur)], "2025-12-10", anteil);
      for (const [i, jahr] of jahre.entries()) await zahle(id, rate, `${jahr}-0${i + 1}-15`);
      for (const jahr of new Set(jahre)) await blatt(jahr);
    },
    60_000,
  );

  it.each(jeRahmen([{}]))(
    "Raten in zwei Jahren: Jedes Blatt trägt nur die Vorsteuer seines Jahres, $kr",
    async ({ kr }) => {
      await firma(kr);
      const id = await beleg(arbeitszimmer(100_000), "2026-02-10");
      await zahle(id, 59_500, "2026-03-15");
      await zahle(id, 59_500, "2027-03-15");
      expect([(await blatt(2026)).vorsteuer, (await blatt(2027)).vorsteuer]).toEqual([9_500, 9_500]);
    },
    60_000,
  );

  it.each(jeRahmen([{}]))(
    "Skonto ist keine Zahlung: Das Blatt trägt nur, was gezahlt ist, $kr",
    async ({ kr }) => {
      await firma(kr);
      const documentId = await beleg(arbeitszimmer(100_000), "2026-02-10");
      await zahle(documentId, 116_620, "2026-03-15");
      await bank.writeOff(actor, { kind: "skontoErhalten", documentId, date: "2026-03-15" });
      expect(await blatt(2026)).toMatchObject({ zeilen: 1, netto: 98_000, steuer: 18_620, betrieblich: 98_000 });
    },
    60_000,
  );
});

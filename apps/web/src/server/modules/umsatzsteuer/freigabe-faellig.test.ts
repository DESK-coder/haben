import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/*
 * Umbuchungen vom Zwischenkonto in ein späteres Jahr erst an ihrem Tag (#2201): Die Vorsteuer aus einem Leistungszeitraum
 * nach dem Belegdatum (#693) wird mit der Ausführung abziehbar (§ 15 Abs. 1 Satz 1 Nr. 1 UStG). Liegt dieser Tag in einem
 * späteren Jahr als dem laufenden, bucht Haben die Freigabe nicht schon beim Buchen des Belegs, sondern im stündlichen
 * Lauf an ihrem Tag, datiert auf diesen Tag und im dann eingestellten Kontenrahmen. Bis dahin steht im neuen Jahr nichts,
 * und Kontenrahmen und Versteuerung lassen sich zum Jahreswechsel umstellen; Kleinunternehmer nicht, solange Vorsteuer
 * ins neue Jahr wartet (§ 15 Abs. 2 Satz 1 Nr. 1 mit § 19 Abs. 1 UStG). Erfundener Fall: Software-Lizenz, 100,00 € netto, 19,00 € Vorsteuer.
 */
describe.skipIf(!testDatabaseUrl)("Freigaben der Vorsteuer in ein späteres Jahr erst an ihrem Tag (#2201)", () => {
  let figures: typeof import("./vat-figures.ts");
  let umsatzsteuer: typeof import("./index.ts");
  let bank: typeof import("../bank/index.ts");
  let documents: typeof import("../belege/documents.ts");
  let cancellation: typeof import("../belege/cancellation.ts");
  let guard: typeof import("../auswertungen/settings-guard.ts");
  let abgleich: typeof import("../auswertungen/abgleich.ts");
  let vorgang: typeof import("../auswertungen/abgleich-vorgang.ts");
  let sql: postgres.Sql;
  const actor = "freigabe-faellig";
  let lauf = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    figures = await import("./vat-figures.ts");
    umsatzsteuer = await import("./index.ts");
    bank = await import("../bank/index.ts");
    documents = await import("../belege/documents.ts");
    cancellation = await import("../belege/cancellation.ts");
    guard = await import("../auswertungen/settings-guard.ts");
    abgleich = await import("../auswertungen/abgleich.ts");
    vorgang = await import("../auswertungen/abgleich-vorgang.ts");
  }, 60_000);

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await sql?.end();
  });

  /** Heute in Haben (today()): nur die Uhr der App, die Datenbank behält ihre */
  const amTag = (tag: string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${tag}T12:00:00Z`) });

  /** Der stündliche Lauf an diesem Tag; wie viele Freigaben er gebucht hat */
  const faellige = async (heute: string) => {
    amTag(heute);
    const { gebucht, fehler } = await umsatzsteuer.runDueFreigaben(heute);
    expect(fehler).toEqual([]);
    return gebucht;
  };

  async function firma(optionen: { kontenrahmen?: "SKR03" | "SKR04"; versteuerung?: "ist" | "soll"; journalAb?: number } = {}) {
    await leeren(sql)`truncate document_cancellations, document_settlements, vat_returns, vat_return_submissions, year_closings,
      write_offs, allocations, cash_entries, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries,
      document_amounts, document_splits, documents, contact_versions, contacts, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban,
        versteuerung, kontenrahmen, rechtsform, kleinunternehmer, payment_term_days, journal_ab)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', 'DE89370400440532013000', ${optionen.versteuerung ?? "soll"}, ${optionen.kontenrahmen ?? "SKR03"},
              'einzelunternehmen', false, 14, ${optionen.journalAb ?? 2025})`;
  }

  /** Gebuchter Eingangsbeleg über die Bank, 100,00 € netto zu 19 % */
  async function beleg(input: { datum: string; von: string; bis: string; erstattetBezahltes?: boolean }) {
    lauf++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 94, lauf % 251, Math.floor(lauf / 251)]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `lizenz-${lauf}.jpg` });
    const vorzeichen = input.erstattetBezahltes ? -1 : 1;
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Lizenzhaus Beispiel GmbH",
        supplierUstId: "",
        invoiceNumber: `L-${lauf}`,
        documentDate: input.datum,
        dueDate: null,
        serviceFrom: input.von,
        serviceTo: input.bis,
        category: "edv",
        payment: "bank",
        note: "",
        privateShare: 0,
        amounts: [{ taxRate: 1900, net: vorzeichen * 10_000, tax: vorzeichen * 1_900 }],
        ...(input.erstattetBezahltes ? { erstattetBezahltes: true } : {}),
      }),
    );
    await documents.bookDocument(actor, id);
    return { id, nummer: `L-${lauf}` };
  }

  async function zahlung(documentId: string, betrag: number, datum: string) {
    const euro = (Math.abs(betrag) / 100).toFixed(2).replace(".", ",");
    const [jahr, monat, tag] = datum.split("-");
    const d = `${tag}.${monat}.${jahr!.slice(2)}`;
    const csv =
      `"Girokonto";"DE89 3704 0044 0532 0130 00"\n\n` +
      `"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n` +
      `"${d}";"${d}";"Gebucht";"Testfirma";"Lizenzhaus Beispiel GmbH";"Lizenz ${++lauf}";"Ausgang";"DE02100100100006820101";"-${euro}";"";"";""\n`;
    await bank.importStatement(actor, { bytes: new TextEncoder().encode(csv), filename: `zahlung-${lauf}.csv` }, null);
    const [umsatz] = await sql`select id from bank_transactions order by created_at desc limit 1`;
    await bank.allocate(actor, { kind: "document", transactionId: umsatz!.id as string, documentId, amount: betrag });
    const [zuordnung] = await sql`select id from allocations where transaction_id = ${umsatz!.id as string} and reverses_id is null`;
    return zuordnung!.id as string;
  }

  const kz66 = async (year: number, month: number) => (await figures.computeVatFigures({ year, month })).kz66;
  const buchungenAb = async (tag: string) => Number((await sql`select count(*)::int as n from journal_entries where date >= ${tag}`)[0]!.n);
  const freigaben = async (id: string) =>
    (
      await sql`select date::text as date, kontenrahmen from journal_entries
                 where source_type = 'freigabe' and source_id = ${id} order by date, created_at`
    ).map((r) => ({ date: r.date as string, kontenrahmen: r.kontenrahmen as string }));
  const zwischenkonto = async () =>
    Number((await sql`select coalesce(sum(debit - credit), 0)::int as s from journal_lines where account in ('1548', '1434')`)[0]!.s);

  async function ohneAbweichung(monate: [number, number][]) {
    for (const [year, month] of monate) {
      expect(
        (await abgleich.vatAbgleich({ year, month })).zeilen.filter((z) => z.journal !== z.quelle),
        `${year}-${month}`,
      ).toEqual([]);
    }
    for (const year of new Set(monate.map(([y]) => y))) {
      expect(
        (await abgleich.euerAbgleich(year)).zeilen.filter((z) => z.journal !== z.quelle),
        `EÜR ${year}`,
      ).toEqual([]);
      expect(await vorgang.vorgangZeilen(year), `Vorgänge ${year}`).toEqual([]);
    }
  }

  it("Jahreslizenz 2027 im Dezember 2026 gebucht (SKR03, Soll): im Januar nichts in 2027, Kleinunternehmer gesperrt, der Lauf bucht am 31.12.2027", async () => {
    await firma();
    amTag("2026-12-10");
    const { id, nummer } = await beleg({ datum: "2026-12-10", von: "2027-01-01", bis: "2027-12-31" });
    expect(await buchungenAb("2027-01-01")).toBe(0);
    expect(await kz66(2026, 12)).toBe(0);
    // Solange die Freigabe wartet, meldet kein Abgleich etwas
    await ohneAbweichung([
      [2026, 12],
      [2027, 1],
    ]);

    const locks = await guard.settingsLocks("2027-01-05");
    expect({ kontenrahmen: locks.kontenrahmen, versteuerung: locks.versteuerung }).toEqual({ kontenrahmen: null, versteuerung: null });
    expect(locks.kleinunternehmer).toContain(`Lizenzhaus Beispiel GmbH · ${nummer}`);
    expect(locks.kleinunternehmer).toMatch(/storniere diese Belege und erfasse sie neu mit „Abziehbare Vorsteuer“ 0 %/);

    expect(await faellige("2027-12-30")).toBe(0);
    expect(await buchungenAb("2027-01-01")).toBe(0);
    expect(await faellige("2027-12-31")).toBe(1);
    expect(await faellige("2027-12-31")).toBe(0);
    expect(await freigaben(id)).toEqual([{ date: "2027-12-31", kontenrahmen: "SKR03" }]);
    expect([await kz66(2027, 1), await kz66(2027, 11), await kz66(2027, 12)]).toEqual([0, 0, 1_900]);
    expect(await zwischenkonto()).toBe(0);
    await ohneAbweichung([
      [2026, 12],
      [2027, 12],
    ]);
  });

  it("Lauf verspätet (SKR04, Ist): Freigabe mit ihrem eigenen Tag, Kz 66 im Monat der Ausführung", async () => {
    await firma({ kontenrahmen: "SKR04", versteuerung: "ist" });
    amTag("2026-12-10");
    const { id } = await beleg({ datum: "2026-12-10", von: "2027-01-01", bis: "2027-01-31" });
    expect(await faellige("2027-03-10")).toBe(1);
    expect(await freigaben(id)).toEqual([{ date: "2027-01-31", kontenrahmen: "SKR04" }]);
    expect([await kz66(2027, 1), await kz66(2027, 2), await kz66(2027, 3)]).toEqual([1_900, 0, 0]);
    expect(await zwischenkonto()).toBe(0);
  });

  it("Kontenrahmen im Januar gewechselt, danach fällig: Freigabe im neuen Rahmen, Abgleiche ohne Abweichung", async () => {
    await firma({ journalAb: 2025 });
    amTag("2025-12-10");
    const { id } = await beleg({ datum: "2025-12-10", von: "2026-01-01", bis: "2026-01-31" });
    amTag("2026-01-05");
    expect((await guard.settingsLocks("2026-01-05")).kontenrahmen).toBeNull();
    // Die Datenbank prüft dieselbe Sperre mit ihrer eigenen Uhr; im Jahr 2026 und später steht noch nichts
    await sql`update company set kontenrahmen = 'SKR04'`;
    expect(await faellige("2026-01-31")).toBe(1);
    expect(await freigaben(id)).toEqual([{ date: "2026-01-31", kontenrahmen: "SKR04" }]);
    expect([await kz66(2025, 12), await kz66(2026, 1)]).toEqual([0, 1_900]);
    expect(await zwischenkonto()).toBe(0);
    await ohneAbweichung([
      [2025, 12],
      [2026, 1],
    ]);
  });

  it("Zahlung im neuen Jahr vor dem Tag (SKR03, Ist): ihr Anteil im Zahlungsmonat, der Rest zur Ausführung", async () => {
    await firma({ versteuerung: "ist" });
    amTag("2026-12-10");
    await beleg({ datum: "2026-12-10", von: "2027-01-01", bis: "2027-03-31" });
    amTag("2027-02-10");
    await zahlung((await sql`select id from documents`)[0]!.id as string, -5_950, "2027-02-10");
    await faellige("2027-03-31");
    expect([await kz66(2026, 12), await kz66(2027, 1), await kz66(2027, 2), await kz66(2027, 3)]).toEqual([0, 0, 950, 950]);
    expect(await zwischenkonto()).toBe(0);
    await ohneAbweichung([
      [2027, 2],
      [2027, 3],
    ]);
  });

  it("Zahlung nach dem Tag, bevor der Lauf gebucht hat (SKR04, Soll): Freigabe zu ihrem Tag nachgeholt", async () => {
    await firma({ kontenrahmen: "SKR04" });
    amTag("2026-12-10");
    const { id } = await beleg({ datum: "2026-12-10", von: "2027-01-01", bis: "2027-01-31" });
    amTag("2027-02-10");
    await zahlung(id, -11_900, "2027-02-05");
    expect(await freigaben(id)).toEqual([{ date: "2027-01-31", kontenrahmen: "SKR04" }]);
    expect(await faellige("2027-02-10")).toBe(0);
    expect([await kz66(2027, 1), await kz66(2027, 2)]).toEqual([1_900, 0]);
    expect(await zwischenkonto()).toBe(0);
  });

  it("Zahlung im Dezember, Aufhebung im Januar vor dem Tag: Dezember bleibt, Januar netto null", async () => {
    await firma();
    amTag("2026-12-10");
    const { id } = await beleg({ datum: "2026-12-10", von: "2027-01-01", bis: "2027-01-31" });
    const zuordnung = await zahlung(id, -11_900, "2026-12-15");
    expect(await buchungenAb("2027-01-01")).toBe(0);
    amTag("2027-01-10");
    await bank.reverseAllocation(actor, zuordnung, "2027-01-10");
    await faellige("2027-01-31");
    expect([await kz66(2026, 12), await kz66(2027, 1)]).toEqual([1_900, 0]);
    expect(await zwischenkonto()).toBe(0);
  });

  it("Storno vor dem Tag: der Lauf bucht nichts; Storno nach dem Lauf: Freigabe umgekehrt", async () => {
    await firma();
    amTag("2026-12-10");
    const vorher = await beleg({ datum: "2026-12-10", von: "2027-01-01", bis: "2027-01-31" });
    await cancellation.cancelDocument(actor, vorher.id, { reason: "Doppelt erfasst" }, "2026-12-20");
    const nachher = await beleg({ datum: "2026-12-11", von: "2027-01-01", bis: "2027-01-31" });
    amTag("2027-02-10");
    expect(await faellige("2027-02-10")).toBe(1);
    await cancellation.cancelDocument(actor, nachher.id, { reason: "Falsch erfasst" }, "2027-02-10");
    expect(await freigaben(vorher.id)).toEqual([]);
    expect(await faellige("2027-02-10")).toBe(0);
    expect([await kz66(2026, 12), await kz66(2027, 1), await kz66(2027, 2)]).toEqual([0, 0, 0]);
    expect(await zwischenkonto()).toBe(0);
  });

  it("Jahr der Ausführung abgeschlossen: der Lauf bucht nichts, die Vorsteuer bleibt geparkt", async () => {
    await firma({ journalAb: 2025 });
    amTag("2025-12-10");
    await beleg({ datum: "2025-12-10", von: "2026-01-01", bis: "2026-01-31" });
    await sql`insert into year_closings (year) values (2026)`;
    amTag("2027-01-10");
    expect(await faellige("2027-01-10")).toBe(0);
    expect(await zwischenkonto()).toBe(1_900);
  });

  it("Gutschrift „erstattet bereits Bezahltes“ (#786) mit Leistung im neuen Jahr: kein Lauf, keine Sperre", async () => {
    await firma();
    amTag("2026-12-10");
    await beleg({ datum: "2026-12-10", von: "2027-01-01", bis: "2027-01-31", erstattetBezahltes: true });
    expect((await guard.settingsLocks("2027-01-05")).kleinunternehmer).toBeNull();
    expect(await faellige("2027-02-10")).toBe(0);
    expect(await zwischenkonto()).toBe(-1_900);
  });
});

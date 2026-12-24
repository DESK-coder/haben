import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * Eigene Sachkonten an den Positionen eines Dauerbelegs (#3673): Die Vorlage merkt sich das Konto je Position, der Lauf
 * gibt es an den Beleg weiter, gebucht wird auf Klick auf das eigene Konto. Beispiel ist ein Telefonvertrag mit 30,00 €
 * Festnetz auf dem Konto der Kategorie und 20,00 € Mobilfunk auf einem eigenen, je netto zu 19 %. Alle Daten sind erfunden.
 */

const KONTEN = {
  SKR03: { telefon: "4920", mobilfunk: "4926", vorsteuer: "1576", verbindlichkeiten: "1600" },
  SKR04: { telefon: "6805", mobilfunk: "6806", vorsteuer: "1406", verbindlichkeiten: "3300" },
} as const;

type Kontenrahmen = keyof typeof KONTEN;

const vertrag = () => ({ bytes: new TextEncoder().encode("%PDF-1.4\n% Telefonvertrag\n%%EOF\n"), filename: "telefonvertrag.pdf" });

describe.skipIf(!testDatabaseUrl)("Dauerbeleg mit eigenem Konto (Postgres, #3673)", () => {
  let dauer: typeof import("./dauerbelege.ts");
  let lauf: typeof import("./dauerbelege-lauf.ts");
  let documents: typeof import("./documents.ts");
  let konten: typeof import("../eigene-konten/index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    dauer = await import("./dauerbelege.ts");
    lauf = await import("./dauerbelege-lauf.ts");
    documents = await import("./documents.ts");
    konten = await import("../eigene-konten/index.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  /** Leere Firma mit einem eigenen Konto „Mobilfunk“ unter Telefon; gibt dessen ID zurück */
  async function reset(kontenrahmen: Kontenrahmen = "SKR03") {
    await leeren(sql)`truncate journal_lines, journal_entries, document_splits, document_amounts, documents, recurring_documents, own_accounts,
      year_closings, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen, kleinunternehmer)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY', 'ist', ${kontenrahmen}, false)`;
    return mobilfunk(KONTEN[kontenrahmen].mobilfunk);
  }

  const mobilfunk = (account: string) => konten.createOwnAccount(actor, { account, name: "Mobilfunk", parentCategory: "telefon" });

  type Eingabe = import("./dauerbelege.ts").DauerbelegInput;
  type Zeile = Eingabe["amounts"][number];

  const zeile = (ownAccountId: string | null, extra: Partial<Zeile> = {}): Zeile => ({
    taxRate: 1900,
    net: 2_000,
    tax: 380,
    category: "telefon",
    ownAccountId,
    ...extra,
  });

  const vorlage = (amounts: Zeile[], extra: Partial<Eingabe> = {}): Eingabe => ({
    name: "Telefonvertrag",
    supplierName: "Nordfunk GmbH",
    payment: "bank",
    amounts,
    taxShown: true,
    recurrence: "P1M",
    nextDate: "2026-08-31",
    endDate: null,
    ...extra,
  });

  const positionenAm = (vorlageId: string, termin: string) =>
    sql`select p.category, p.own_account_id, p.net from document_splits p join documents d on d.id = p.document_id
      where d.recurring_document_id = ${vorlageId} and d.document_date = ${termin} order by p.position`;

  it.each(["SKR03", "SKR04"] as const)("%s: der Beleg zum Termin trägt das Konto, gebucht wird darauf; der gleiche Satz daneben geht", async (rahmen) => {
    const k = KONTEN[rahmen];
    const own = await reset(rahmen);
    const { id } = await dauer.createDauerbeleg(actor, vorlage([zeile(null, { net: 3_000, tax: 570 }), zeile(own)]), vertrag());
    expect((await dauer.getDauerbeleg(id))?.vorlage.amounts.map((a) => a.ownAccountId ?? null)).toEqual([null, own]);

    expect(await lauf.runDueDauerbelege("2026-08-31")).toEqual({ created: 1, errors: [] });
    const [beleg] = await sql`select id from documents where recurring_document_id = ${id}`;
    expect((await documents.getDocument(beleg!.id))?.positionen).toMatchObject([
      { category: "telefon", ownAccountId: null, net: 3_000 },
      { category: "telefon", ownAccountId: own, net: 2_000 },
    ]);
    await documents.bookDocument(actor, beleg!.id);
    const zeilen = await sql`select l.account, sum(l.debit)::int as soll, sum(l.credit)::int as haben from journal_lines l
      join journal_entries e on e.id = l.entry_id where e.source_id = ${beleg!.id} group by l.account order by l.account`;
    expect(zeilen).toEqual(
      [
        { account: k.telefon, soll: 3_000, haben: 0 },
        { account: k.mobilfunk, soll: 2_000, haben: 0 },
        { account: k.vorsteuer, soll: 950, haben: 0 },
        { account: k.verbindlichkeiten, soll: 0, haben: 5_950 },
      ].sort((a, b) => a.account.localeCompare(b.account)),
    );
  });

  it("lehnt ab: fremde Elternkategorie, Entnahme, unbekanntes Konto, dasselbe Konto zweimal zum selben Satz", async () => {
    const own = await reset();
    const anlegen = (...amounts: Zeile[]) => dauer.createDauerbeleg(actor, vorlage(amounts), vertrag());
    await expect(anlegen(zeile(own, { category: "internet" }))).rejects.toThrow("Die Elternkategorie des eigenen Kontos passt nicht zur Kategorie.");
    await expect(anlegen(zeile(null), zeile(own, { category: "privatentnahme" }))).rejects.toThrow("Die Elternkategorie des eigenen Kontos passt nicht");
    await expect(anlegen(zeile("00000000-0000-4000-8000-000000000000"))).rejects.toThrow("Konto nicht gefunden.");
    await expect(anlegen(zeile(own), zeile(own))).rejects.toThrow("Jeder Steuersatz nur einmal");
    expect(await dauer.listDauerbelege()).toHaveLength(0);
  });

  it("archiviert: Die Vorlage behält das Konto, auch ihre Belege; eine andere bekommt es nicht mehr", async () => {
    const own = await reset();
    const { id } = await dauer.createDauerbeleg(actor, vorlage([zeile(own)]), vertrag());
    await konten.setOwnAccountArchived(actor, own, true);

    await expect(dauer.createDauerbeleg(actor, vorlage([zeile(own)]), vertrag())).rejects.toThrow("Das eigene Konto ist archiviert.");
    await dauer.updateDauerbeleg(actor, id, vorlage([zeile(own)], { name: "Telefonvertrag neu" }), null);
    expect(await lauf.runDueDauerbelege("2026-08-31")).toEqual({ created: 1, errors: [] });
    expect(await positionenAm(id, "2026-08-31")).toMatchObject([{ own_account_id: own }]);
    const [beleg] = await sql`select id from documents where recurring_document_id = ${id}`;
    await documents.bookDocument(actor, beleg!.id);
    expect(await sql`select debit from journal_lines where account = '4926'`).toEqual([{ debit: 2_000 }]);

    // Abgewählt ist es weg: Danach nimmt auch diese Vorlage das archivierte Konto nicht mehr
    await dauer.updateDauerbeleg(actor, id, vorlage([zeile(null)], { nextDate: "2026-09-30" }), null);
    await expect(dauer.updateDauerbeleg(actor, id, vorlage([zeile(own)], { nextDate: "2026-09-30" }), null)).rejects.toThrow(
      "Das eigene Konto ist archiviert.",
    );
  });

  it("eine Änderung gilt nur für künftige Belege", async () => {
    const own = await reset();
    const { id } = await dauer.createDauerbeleg(actor, vorlage([zeile(null)]), vertrag());
    await lauf.runDueDauerbelege("2026-08-31");
    await dauer.updateDauerbeleg(actor, id, vorlage([zeile(own)], { nextDate: "2026-09-30" }), null);
    await lauf.runDueDauerbelege("2026-09-30");
    expect(await positionenAm(id, "2026-08-31")).toMatchObject([{ own_account_id: null }]);
    expect(await positionenAm(id, "2026-09-30")).toMatchObject([{ own_account_id: own }]);
  });

  it("löscht kein Konto, das nur noch in einem beendeten Dauerbeleg steht: Er lässt sich fortsetzen", async () => {
    const own = await reset();
    const { id } = await dauer.createDauerbeleg(actor, vorlage([zeile(own)]), vertrag());
    await dauer.setDauerbelegStatus(actor, id, "beenden", "2026-08-01");
    await expect(konten.deleteOwnAccount(actor, own)).rejects.toThrow("steht im Dauerbeleg „Telefonvertrag“");
    expect(await konten.listOwnAccounts()).toHaveLength(1);
  });

  it("löscht kein Konto, das eine Vorlage nutzt, auch keine pausierte; nach dem Abwählen geht es", async () => {
    const own = await reset();
    const { id } = await dauer.createDauerbeleg(actor, vorlage([zeile(null, { net: 3_000, tax: 570 }), zeile(own)]), vertrag());
    await dauer.setDauerbelegStatus(actor, id, "pausieren", "2026-08-01");
    await expect(konten.deleteOwnAccount(actor, own)).rejects.toThrow("Das Konto 4926 steht im Dauerbeleg „Telefonvertrag“; es lässt sich nur archivieren.");
    await dauer.updateDauerbeleg(actor, id, vorlage([zeile(null)]), null);
    await konten.deleteOwnAccount(actor, own);
    expect(await konten.listOwnAccounts()).toHaveLength(0);
  });

  /** Kehrt zurück, sobald eine andere Verbindung an einer Sperre steht */
  const jemandWartet = () =>
    expect
      .poll(async () => (await sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length, {
        timeout: 10_000,
      })
      .toBeGreaterThan(0);

  it("wartet auf ein gleichzeitiges Löschen des Kontos, statt eine Vorlage mit einem gelöschten Konto zu speichern", async () => {
    const own = await reset();
    const { speichern } = await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      await tx`delete from own_accounts where id = ${own}`;
      const angelegt = dauer.createDauerbeleg(actor, vorlage([zeile(own)]), vertrag());
      const speichern = expect(angelegt).rejects.toThrow("Konto nicht gefunden.");
      // Erst abschließen, wenn das Speichern an der Sperre des Kontos steht
      await jemandWartet();
      return { speichern };
    });
    await speichern;
    expect(await dauer.listDauerbelege()).toHaveLength(0);
  });

  it("der Lauf wartet auf ein gleichzeitiges Archivieren des Kontos, ohne sich mit ihm zu verklemmen", async () => {
    const own = await reset();
    const { id } = await dauer.createDauerbeleg(actor, vorlage([zeile(own)]), vertrag());
    const { ergebnis } = await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      await tx`select id from own_accounts where id = ${own} for update`;
      const ergebnis = lauf.runDueDauerbelege("2026-08-31");
      await jemandWartet();
      await tx`update own_accounts set archived_at = now() where id = ${own}`;
      return { ergebnis };
    });
    expect(await ergebnis).toEqual({ created: 1, errors: [] });
    expect(await positionenAm(id, "2026-08-31")).toMatchObject([{ own_account_id: own }]);
  });

  it("nach einem Wechsel des Kontenrahmens entsteht der Beleg mit der Kategorie, ohne das alte Konto", async () => {
    const own = await reset("SKR03");
    const { id } = await dauer.createDauerbeleg(actor, vorlage([zeile(null, { net: 3_000, tax: 570 }), zeile(own)]), vertrag());
    await sql`update company set kontenrahmen = 'SKR04'`;
    expect(await lauf.runDueDauerbelege("2026-08-31")).toEqual({ created: 1, errors: [] });
    expect(await positionenAm(id, "2026-08-31")).toEqual([
      { category: "telefon", own_account_id: null, net: 3_000 },
      { category: "telefon", own_account_id: null, net: 2_000 },
    ]);
  });

  it("eine Vorlage von vor der Änderung, ohne Konto an der Position, läuft weiter und lässt sich speichern", async () => {
    await reset();
    const { id } = await dauer.createDauerbeleg(actor, vorlage([zeile(null)]), vertrag());
    await sql`update recurring_documents set amounts = (select jsonb_agg(a - 'ownAccountId') from jsonb_array_elements(amounts) a) where id = ${id}`;
    expect(await lauf.runDueDauerbelege("2026-08-31")).toEqual({ created: 1, errors: [] });
    expect(await positionenAm(id, "2026-08-31")).toEqual([{ category: "telefon", own_account_id: null, net: 2_000 }]);
    const { ownAccountId: _ohne, ...alt } = zeile(null);
    await dauer.updateDauerbeleg(actor, id, vorlage([alt], { nextDate: "2026-09-30" }), null);
  });
});

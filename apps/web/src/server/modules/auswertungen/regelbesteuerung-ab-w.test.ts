import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { wechseltageSetzen } from "../../db/test-protokoll.ts";

describe.skipIf(!testDatabaseUrl)("Regelbesteuerung ab: der bisherige Wechsel W im Trigger (Postgres)", () => {
  let sql: postgres.Sql;
  let company: typeof import("../stammdaten/company.ts");
  let verlauf: typeof import("../stammdaten/kleinunternehmer-verlauf.ts");
  let guard: typeof import("./settings-guard.ts");
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
  const year = Number(today.slice(0, 4));
  const vj = year - 1;
  const actor = "test:regelbesteuerung-ab-w";

  beforeAll(async () => {
    sql = await setupTestDb();
    company = await import("../stammdaten/company.ts");
    verlauf = await import("../stammdaten/kleinunternehmer-verlauf.ts");
    guard = await import("./settings-guard.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await leeren(sql)`truncate journal_lines, journal_entries, invoice_lines, invoices, invoice_number_counters, contact_versions, contacts,
      vat_return_submissions, vat_returns, annual_submissions, vat_frequencies, einrichtung, company, seals, audit_log, audit_chain cascade`;
  });

  async function buchen(date: string) {
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      const [entry] = await tx`insert into journal_entries (date, description, source_type, source_id, kontenrahmen)
        values (${date}, 'Erlös Test', 'manuell', gen_random_uuid(), 'SKR03') returning id`;
      await tx`insert into journal_lines (entry_id, account, debit, credit) values (${entry!.id}, '1200', 10000, 0), (${entry!.id}, '8200', 0, 10000)`;
      await tx`update journal_entries set locked_at = now() where id = ${entry!.id}`;
    });
  }

  const ohneApp = (set: string) =>
    sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      await tx.unsafe(`update company set ${set} where id = 1`);
    });

  async function letzterFirmenEintrag(): Promise<number> {
    const [{ seq }] = (await sql`select max(seq)::int as seq from audit_log where table_name = 'company'`) as unknown as [{ seq: number }];
    return seq;
  }

  /** Regelbesteuerung (Vorgabe 05.01., bestätigt 10.01.), Kleinunternehmer ab 01.03., ohne Tag zurück am 01.05. des Vorjahrs */
  async function regelKleinRegel() {
    const initial = await company.loadCompany();
    const vorgabe = await letzterFirmenEintrag();
    const regel = company.companySchema.parse({ ...initial, name: "Musterbetrieb Test", kleinunternehmer: false });
    await guard.saveCompany(actor, regel, today);
    const r0 = await letzterFirmenEintrag();
    await guard.saveCompany(actor, { ...regel, kleinunternehmer: true }, today);
    const r1 = await letzterFirmenEintrag();
    const ku = company.companySchema.parse({ ...(await company.loadCompany()), kleinunternehmer: true });
    await guard.saveCompany(actor, { ...ku, kleinunternehmer: false }, today);
    const r2 = await letzterFirmenEintrag();
    await wechseltageSetzen(sql, { [vorgabe]: `${vj}-01-05`, [r0]: `${vj}-01-10`, [r1]: `${vj}-03-01`, [r2]: `${vj}-05-01` });
    expect(await verlauf.kleinunternehmerForMonth(vj, 2)).toBe(false);
    expect(await verlauf.kleinunternehmerForMonth(vj, 4)).toBe(true);
    expect(await verlauf.kleinunternehmerForMonth(vj, 5)).toBe(false);
  }

  async function neuAnlegenOhneTag() {
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      await tx`create temp table firma on commit drop as select * from company`;
      await tx`update firma set regelbesteuerung_ab = null`;
      await tx`delete from company where id = 1`;
      await tx`insert into company select * from firma`;
    });
  }

  it.each([true, false])("nach einer Buchung ab dem bisherigen Wechsel keinen gesperrten Tag vorschlagen (Tag angegeben: %s)", async (angegeben) => {
    await regelKleinRegel();
    const jetzt = company.companySchema.parse(await company.loadCompany());
    if (angegeben) await guard.saveCompany(actor, { ...jetzt, regelbesteuerungAb: `${vj}-05-01` }, today);
    await buchen(`${vj}-06-10`);

    // Ab Mai schon gebucht: Weder der Tag nach der Buchung noch das Leeren des Feldes verlegt den Wechsel.
    const verschieben = (tag: string | null) => guard.saveCompany(actor, { ...jetzt, regelbesteuerungAb: tag }, today);
    await verschieben(null);
    expect(await verlauf.kleinunternehmerForMonth(vj, 5)).toBe(false);
    await expect(verschieben(`${vj}-06-11`)).rejects.toThrow("Regelbesteuerung ab");
    await expect(verschieben(`${vj}-03-01`)).rejects.toThrow("Der Tag lässt sich nicht mehr ändern.");
    await expect(verschieben(`${vj}-04-01`)).rejects.toThrow("Der Tag lässt sich nicht mehr ändern.");
  });

  it("W ist der früheste Tag nach K, nicht der des ersten Eintrags (Gegenprobe min statt ORDER BY a.seq LIMIT 1)", async () => {
    // Kleinunternehmer ab 01.03., am 01.05. ohne Tag ausgeschaltet, dann per App auf „Regelbesteuerung ab 01.04.“ vorgezogen
    await regelKleinRegel();
    const jetzt = company.companySchema.parse(await company.loadCompany());
    await guard.saveCompany(actor, { ...jetzt, regelbesteuerungAb: `${vj}-04-01` }, today);
    expect(await verlauf.kleinunternehmerForMonth(vj, 4)).toBe(false);
    // An der App vorbei ohne Tag neu angelegt; der Verlauf behält den 01.04.
    await neuAnlegenOhneTag();
    await buchen(`${vj}-04-15`);
    expect(await verlauf.kleinunternehmerForMonth(vj, 4)).toBe(false);
    // Ein Tag 01.06. machte April und Mai zum Kleinunternehmer, samt der Buchung im April
    await expect(ohneApp(`regelbesteuerung_ab = '${vj}-06-01'`)).rejects.toThrow("Regelbesteuerung ab");
    expect(await verlauf.kleinunternehmerForMonth(vj, 4)).toBe(false);
  });

  it("ein in der App nach hinten verschobener Tag: die Datenbank prüft wie die App ab dem bisherigen Tag (Gegenprobe coalesce(OLD.regelbesteuerung_ab, …))", async () => {
    // Kleinunternehmer ab 01.03. des Vorjahrs, ausgeschaltet mit „Regelbesteuerung ab 01.04.“, dann auf 01.06. verschoben
    const initial = await company.loadCompany();
    const regel = company.companySchema.parse({ ...initial, name: "Musterbetrieb Test", kleinunternehmer: false });
    await guard.saveCompany(actor, regel, today);
    const r0 = await letzterFirmenEintrag();
    await guard.saveCompany(actor, { ...regel, kleinunternehmer: true }, today);
    const r1 = await letzterFirmenEintrag();
    await wechseltageSetzen(sql, { [r0]: `${vj}-01-10`, [r1]: `${vj}-03-01` });
    const ku = company.companySchema.parse({ ...(await company.loadCompany()), kleinunternehmer: true });
    await guard.saveCompany(actor, { ...ku, kleinunternehmer: false, regelbesteuerungAb: `${vj}-04-01` }, today);
    await guard.saveCompany(actor, { ...ku, kleinunternehmer: false, regelbesteuerungAb: `${vj}-06-01` }, today);
    // Im April als Kleinunternehmer gebucht
    await buchen(`${vj}-04-15`);
    expect(await verlauf.kleinunternehmerForMonth(vj, 4)).toBe(true);
    // Auf 01.07. verschieben ändert nur Juni; die App lässt es zu, die Datenbank darf es nicht ablehnen
    const jetzt = company.companySchema.parse(await company.loadCompany());
    await guard.saveCompany(actor, { ...jetzt, regelbesteuerungAb: `${vj}-07-01` }, today);
    expect(await sql`select regelbesteuerung_ab::text as ab from company`).toEqual([{ ab: `${vj}-07-01` }]);
    expect(await verlauf.kleinunternehmerForMonth(vj, 6)).toBe(true);
  });

  it("Kleinunternehmer am selben Tag ein- und ausgeschaltet: ein späterer Tag deutet Gebuchtes davor nicht um, auch an der App vorbei (Review Runde 4)", async () => {
    // Regelbesteuerung seit 10.01. des Vorjahrs, am 01.03. Kleinunternehmer ein- und am selben Tag ohne Tag wieder ausgeschaltet
    const initial = await company.loadCompany();
    const regel = company.companySchema.parse({ ...initial, name: "Musterbetrieb Test", kleinunternehmer: false });
    await guard.saveCompany(actor, regel, today);
    const r0 = await letzterFirmenEintrag();
    await guard.saveCompany(actor, { ...regel, kleinunternehmer: true }, today);
    const r1 = await letzterFirmenEintrag();
    await guard.saveCompany(actor, { ...regel, kleinunternehmer: false }, today);
    const r2 = await letzterFirmenEintrag();
    await wechseltageSetzen(sql, { [r0]: `${vj}-01-10`, [r1]: `${vj}-03-01`, [r2]: `${vj}-03-01` });
    await buchen(`${vj}-02-15`);
    expect(await verlauf.kleinunternehmerForMonth(vj, 2)).toBe(false);
    // Die App lehnt „Regelbesteuerung ab 01.04.“ ab: Bis 31.03. gälte dann der Kleinunternehmer, samt Februar …
    const jetzt = company.companySchema.parse(await company.loadCompany());
    await expect(guard.saveCompany(actor, { ...jetzt, regelbesteuerungAb: `${vj}-04-01` }, today)).rejects.toThrow("schon eine Buchung");
    // … die Datenbank soll es an der App vorbei ebenso
    await expect(ohneApp(`regelbesteuerung_ab = '${vj}-04-01'`)).rejects.toThrow("Regelbesteuerung ab");
    expect(await verlauf.kleinunternehmerForMonth(vj, 2)).toBe(false);
  });
});

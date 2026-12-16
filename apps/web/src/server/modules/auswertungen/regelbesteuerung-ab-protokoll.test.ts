import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { wechseltageSetzen } from "../../db/test-protokoll.ts";

describe.skipIf(!testDatabaseUrl)("Regelbesteuerung ab: Protokoll und Sperre der Datenbank (Postgres)", () => {
  let sql: postgres.Sql;
  let company: typeof import("../stammdaten/company.ts");
  let verlauf: typeof import("../stammdaten/kleinunternehmer-verlauf.ts");
  let guard: typeof import("./settings-guard.ts");
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
  const year = Number(today.slice(0, 4));
  const vj = year - 1;
  const januar = `${year}-01-01`;
  const actor = "test:regelbesteuerung-ab-protokoll";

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

  it("W ist der Wechsel nach K, nicht der erste Eintrag ohne Kleinunternehmer überhaupt (Gegenprobe a.seq > k_seq)", async () => {
    await regelKleinRegel();
    // Im Februar regelbesteuert gebucht: Der Tag 01.06. ändert nur Mai, die Buchung bleibt unter Regelbesteuerung
    await buchen(`${vj}-02-15`);
    await ohneApp(`regelbesteuerung_ab = '${vj}-06-01'`);
    expect(await verlauf.kleinunternehmerForMonth(vj, 2)).toBe(false);
    expect(await verlauf.kleinunternehmerForMonth(vj, 5)).toBe(true);
  });

  it("W ist der erste Eintrag ohne Kleinunternehmer nach K, nicht der letzte (Gegenprobe min statt max)", async () => {
    await regelKleinRegel();
    await ohneApp("name = 'Musterbetrieb Umbenannt'");
    await wechseltageSetzen(sql, { [await letzterFirmenEintrag()]: `${vj}-08-01` });
    // Im Juli regelbesteuert gebucht; der Tag 01.09. machte die Zeit ab 01.05. zum Kleinunternehmer
    await buchen(`${vj}-07-01`);
    await expect(ohneApp(`regelbesteuerung_ab = '${vj}-09-01'`)).rejects.toThrow("schon gebucht");
    expect(await verlauf.kleinunternehmerForMonth(vj, 7)).toBe(false);
  });

  it("erst nach dem Einschalten Gebuchtes macht die Vorgabe nicht benutzt (Gegenprobe a.seq < erst_seq)", async () => {
    await company.loadCompany();
    await ohneApp("name = 'Musterbetrieb Test'");
    await ohneApp("kleinunternehmer = true");
    await buchen(`${vj}-06-15`);
    // Wie die App: Die Vorgabe zählt nicht, vor dem 01.12. bleibt Kleinunternehmer
    await ohneApp(`kleinunternehmer = false, regelbesteuerung_ab = '${vj}-12-01'`);
    expect(await verlauf.kleinunternehmerForMonth(vj, 6)).toBe(true);
    expect(await verlauf.kleinunternehmerForMonth(vj, 12)).toBe(false);
  });

  it("eine vor der Einrichtung gesendete Voranmeldung macht die Vorgabe benutzt (Gegenprobe vat_returns)", async () => {
    await company.loadCompany();
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      await tx`insert into vat_returns (year, month, status, sent_at, locked_at) values (${vj}, 6, 'sent', now(), now())`;
    });
    const initial = await company.loadCompany();
    await guard.saveCompany(actor, company.companySchema.parse({ ...initial, name: "Musterbetrieb Test", kleinunternehmer: true }), today);
    expect(await verlauf.kleinunternehmerForMonth(vj, 6)).toBe(false);
    await expect(ohneApp(`kleinunternehmer = false, regelbesteuerung_ab = '${vj}-12-01'`)).rejects.toThrow("nach dem letzten Wechsel zum Kleinunternehmer");
    expect(await verlauf.kleinunternehmerForMonth(vj, 6)).toBe(false);
  });

  it("ein gelöschter Firmeneintrag ist keine erste Einstellung (Gegenprobe jsonb_typeof)", async () => {
    await company.loadCompany();
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      await tx`delete from company where id = 1`;
    });
    await company.loadCompany();
    await buchen(`${vj}-06-15`);
    const initial = await company.loadCompany();
    await guard.saveCompany(actor, company.companySchema.parse({ ...initial, name: "Musterbetrieb Test", kleinunternehmer: true }), today);
    // App: vor der ersten Einstellung gebucht, die Vorgabe (Regelbesteuerung) zählt
    expect(await verlauf.kleinunternehmerForMonth(vj, 6)).toBe(false);
    await expect(ohneApp(`kleinunternehmer = false, regelbesteuerung_ab = '${vj}-12-01'`)).rejects.toThrow("nach dem letzten Wechsel zum Kleinunternehmer");
  });

  it("unbestätigte Neuanlage nach dem Einschalten bleibt in der App ohne Wirkung, sperrt aber Gebuchtes ab der Neuanlage", async () => {
    await sql`insert into company (id, kleinunternehmer) values (1, true)`;
    const an = await letzterFirmenEintrag();
    await sql`delete from company`;
    await company.loadCompany();
    await wechseltageSetzen(sql, { [an]: `${vj}-01-01`, [await letzterFirmenEintrag()]: `${vj}-03-01` });
    await buchen(`${vj}-04-01`);
    expect(await verlauf.kleinunternehmerForMonth(vj, 4)).toBe(true);
    await expect(ohneApp(`regelbesteuerung_ab = '${vj}-06-01'`)).rejects.toThrow("schon gebucht");
  });

  it("Firmendaten ohne Tag neu angelegt: ein späterer Tag deutet Gebuchtes nach dem alten Tag nicht um", async () => {
    // Regelbesteuerung, Kleinunternehmer ab 01.03., am 01.08. ausgeschaltet mit „Regelbesteuerung ab 01.05.“ (Vorjahr)
    const initial = await company.loadCompany();
    const regel = company.companySchema.parse({ ...initial, name: "Musterbetrieb Test", kleinunternehmer: false });
    await guard.saveCompany(actor, regel, today);
    const r0 = await letzterFirmenEintrag();
    await guard.saveCompany(actor, { ...regel, kleinunternehmer: true }, today);
    const r1 = await letzterFirmenEintrag();
    await wechseltageSetzen(sql, { [r0]: `${vj}-01-10`, [r1]: `${vj}-03-01` });
    const ku = company.companySchema.parse({ ...(await company.loadCompany()), kleinunternehmer: true });
    await guard.saveCompany(actor, { ...ku, kleinunternehmer: false, regelbesteuerungAb: `${vj}-05-01` }, today);
    await wechseltageSetzen(sql, { [await letzterFirmenEintrag()]: `${vj}-08-01` });
    // An der App vorbei, solange noch nichts gebucht ist: Firmendaten löschen und ohne Tag neu anlegen
    // (company_regelbesteuerung_insert lässt das zu); der Verlauf behält den 01.05.
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      await tx`create temp table firma on commit drop as select * from company`;
      await tx`update firma set regelbesteuerung_ab = null`;
      await tx`delete from company where id = 1`;
      await tx`insert into company select * from firma`;
    });
    expect(await sql`select regelbesteuerung_ab from company`).toEqual([{ regelbesteuerung_ab: null }]);
    // Im Juni regelbesteuert gebucht
    await buchen(`${vj}-06-15`);
    expect(await verlauf.kleinunternehmerForMonth(vj, 6)).toBe(false);
    // Ein Tag 01.09. machte die Zeit ab 01.05. zum Kleinunternehmer, samt der Buchung im Juni: Die App lehnt ab …
    const jetzt = company.companySchema.parse(await company.loadCompany());
    await expect(guard.saveCompany(actor, { ...jetzt, regelbesteuerungAb: `${vj}-09-01` }, today)).rejects.toThrow("schon eine Buchung");
    // … die Datenbank soll es an der App vorbei ebenso
    await expect(ohneApp(`regelbesteuerung_ab = '${vj}-09-01'`)).rejects.toThrow("Regelbesteuerung ab");
    expect(await verlauf.kleinunternehmerForMonth(vj, 6)).toBe(false);
  });

  it.skipIf(today === januar)("Ausschalten ohne bestätigte Firmendaten zählt als Regelbesteuerung (Gegenprobe Kleinunternehmer geändert)", async () => {
    await company.loadCompany();
    await ohneApp("name = 'Musterbetrieb Test'");
    await ohneApp("kleinunternehmer = true");
    const k1 = await letzterFirmenEintrag();
    await ohneApp("kleinunternehmer = false");
    const x = await letzterFirmenEintrag();
    await wechseltageSetzen(sql, { [k1]: `${vj}-01-10`, [x]: `${vj}-03-01` });
    await ohneApp("kleinunternehmer = true");
    // App: Regelbesteuerung ab 01.03. des Vorjahrs, Kleinunternehmer seit heute; der 1. Januar liegt davor
    expect(await verlauf.kleinunternehmerForMonth(vj, 6)).toBe(false);
    await expect(ohneApp(`kleinunternehmer = false, regelbesteuerung_ab = '${januar}'`)).rejects.toThrow("nach dem letzten Wechsel zum Kleinunternehmer");
  });

  it.skipIf(today === januar)("ein nachgetragener Tag ohne bestätigte Firmendaten zählt als Regelbesteuerung (Gegenprobe Tag geändert)", async () => {
    await company.loadCompany();
    await ohneApp(`regelbesteuerung_ab = '${vj}-06-01'`);
    await ohneApp("kleinunternehmer = true, regelbesteuerung_ab = null");
    // App: Kleinunternehmer bis 31.05., Regelbesteuerung ab 01.06. des Vorjahrs, Kleinunternehmer seit heute
    expect(await verlauf.kleinunternehmerForMonth(vj, 6)).toBe(false);
    await expect(ohneApp(`kleinunternehmer = false, regelbesteuerung_ab = '${januar}'`)).rejects.toThrow("nach dem letzten Wechsel zum Kleinunternehmer");
  });
});

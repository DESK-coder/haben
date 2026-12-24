import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/**
 * Vorschlag der Sondervorauszahlung aus den gesendeten Voranmeldungen des Vorjahres (§ 47 UStDV). Hochgerechnet wird ab
 * dem Beginn der Tätigkeit, den das Gründungsdatum nennt, nicht ab der ersten Buchung (#2789). Voranmeldungen, die
 * außerhalb von Haben abgegeben wurden, fehlen in der Summe; der Vorschlag nennt sie.
 */
describe.skipIf(!testDatabaseUrl)("Vorschlag der Sondervorauszahlung (Postgres)", () => {
  let dauerfrist: typeof import("./dauerfrist.ts");
  let zeitraum: typeof import("./zeitraum.ts");
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = await setupTestDb();
    dauerfrist = await import("./dauerfrist.ts");
    zeitraum = await import("./zeitraum.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  /**
   * Firma mit monatlicher Abgabe 2025 und 2026. Den Stand als Kleinunternehmer liest der Vorschlag aus dem Protokoll der
   * Firmendaten; deshalb leert `firma` es mit, sonst hinge ein Test vom vorigen ab (Review #2789).
   */
  async function firma(kontenrahmen: "SKR03" | "SKR04", versteuerung: "ist" | "soll", foundedOn: string | null, kleinunternehmer = false) {
    await leeren(sql)`truncate vat_extension_submissions, vat_extensions, vat_frequencies, vat_return_submissions, vat_returns,
      accounting_transitions, year_closings, journal_lines, journal_entries, company, seals, audit_log, audit_chain cascade`;
    await sql`insert into company (id, name, steuernummer, bundesland, versteuerung, kontenrahmen, founded_on, kleinunternehmer)
      values (1, 'Testfirma', '198/113/10010', 'BY', ${versteuerung}, ${kontenrahmen}, ${foundedOn}, ${kleinunternehmer})`;
    await sql`insert into vat_frequencies (year, from_month, frequency) values (2025, 1, 'monatlich'), (2026, 1, 'monatlich')`;
  }

  /** Erste Buchung, eine Einlage auf die Bank; `eroeffnung` übernimmt wie die Eröffnungsbuchung einen älteren Betrieb */
  async function ersteBuchung(date: string, kontenrahmen: "SKR03" | "SKR04", sourceType: "manuell" | "eroeffnung" = "manuell") {
    const [bank, einlage] = kontenrahmen === "SKR03" ? ["1200", "1890"] : ["1800", "2180"];
    await sql.begin(async (tx) => {
      const [e] = await tx`insert into journal_entries (date, description, source_type, source_id, kontenrahmen)
        values (${date}, 'Start', ${sourceType}, gen_random_uuid(), ${kontenrahmen}) returning id`;
      await tx`insert into journal_lines (entry_id, account, debit, credit) values (${e!.id}, ${bank}, 100, 0), (${e!.id}, ${einlage}, 0, 100)`;
      await tx`update journal_entries set locked_at = now() where id = ${e!.id}`;
    });
  }

  /** Gesendete Voranmeldung, wie sie nach einer Echtübermittlung in der Datenbank steht */
  async function gesendet(year: number, month: number, kz83: number, kz39 = 0) {
    await sql`insert into vat_returns (year, month, kz83, kz39, status, source, sent_at, locked_at)
      values (${year}, ${month}, ${kz83}, ${kz39}, 'sent', 'manuell', now(), now())`;
  }

  const vorschlag = async (year: number, foundedOn: string | null) =>
    (await dauerfrist.dauerfristOverview(year, await zeitraum.loadFrequencies(), { bundesland: "BY", foundedOn })).vorschlag;

  const monate = (...months: number[]) => months.map((month) => ({ year: 2025, month }));

  it("ein Elftel der Vorauszahlungen des Vorjahres zuzüglich der angerechneten Sondervorauszahlung", async () => {
    await firma("SKR03", "soll", null);
    await ersteBuchung("2024-03-01", "SKR03");
    for (let month = 1; month <= 11; month++) await gesendet(2025, month, 350_000);
    // Dezember: 4.000 € abzüglich 500 € Sondervorauszahlung; berichtigt zählt die neueste
    await gesendet(2025, 12, 100_000, 500_000);
    await gesendet(2025, 12, 350_000, 50_000);
    // 11 × 3.500 + 3.500 + 500 = 42.500 € / 11 = 3.863,63 € → 3.863 €
    expect(await vorschlag(2026, null)).toMatchObject({
      vorauszahlungen: 4_200_000,
      angerechnet: 50_000,
      months: 12,
      periods: 12,
      betrag: 386_300,
      fehlend: [],
    });
  }, 30_000);

  it("ohne Gründungsdatum hochgerechnet ab der ersten Buchung im Vorjahr (§ 47 Abs. 2 UStDV)", async () => {
    await firma("SKR03", "ist", null);
    await ersteBuchung("2025-09-15", "SKR03");
    for (const month of [9, 10, 11, 12]) await gesendet(2025, month, 275_000);
    // 11.000 € in vier angefangenen Monaten → 33.000 € → 3.000 €
    expect(await vorschlag(2026, null)).toMatchObject({ months: 4, betrag: 300_000, fehlend: [] });
    expect(await vorschlag(2025, null)).toBeNull();
  }, 30_000);

  // #2789, Fall „spät gebucht“: Gründung am 03.03.2025, die erste Buchung erst am 14.05.2025, die Voranmeldungen für März
  // und April mit 0 € außerhalb von Haben. Tätig war das Unternehmen ab März: zehn angefangene Monate (§ 47 Abs. 2 Satz 2
  // UStDV). 16.000 € × 12 / 10 = 19.200 €, davon ein Elftel 1.745,45 € → 1.745 €; ab der ersten Buchung wären es acht
  // Monate und 2.181 €.
  it("Gründung im Vorjahr vor der ersten Buchung: hochgerechnet ab dem Gründungsdatum, fehlende Monate genannt (SKR03, Ist)", async () => {
    await firma("SKR03", "ist", "2025-03-03");
    await ersteBuchung("2025-05-14", "SKR03");
    for (let month = 5; month <= 12; month++) await gesendet(2025, month, 200_000);
    expect(await vorschlag(2026, "2025-03-03")).toMatchObject({ vorauszahlungen: 1_600_000, months: 10, periods: 8, betrag: 174_500, fehlend: monate(3, 4) });
  }, 30_000);

  // #2789, Fall „Wechsel zu Haben“: tätig seit 2019, in Haben ab 01.07.2025. Hochgerechnet wird nicht, denn tätig war das
  // Unternehmen das ganze Jahr; die Voranmeldungen Januar bis Juni fehlen in der Summe und stehen im Vorschlag.
  it("Wechsel zu Haben im Vorjahr: nicht hochgerechnet, Januar bis Juni fehlen (SKR04, Soll)", async () => {
    await firma("SKR04", "soll", "2019-04-01");
    await ersteBuchung("2025-07-01", "SKR04");
    for (let month = 7; month <= 12; month++) await gesendet(2025, month, 150_000);
    expect(await vorschlag(2026, "2019-04-01")).toMatchObject({
      vorauszahlungen: 900_000,
      months: 12,
      periods: 6,
      betrag: 81_800,
      fehlend: monate(1, 2, 3, 4, 5, 6),
    });
  }, 30_000);

  // Vorbereitung ab April mit Vorsteuer-Überschüssen, Gründungsdatum erst der 01.07.2025. Summe und Monate gelten für
  // denselben Zeitraum, April bis Dezember: 12.000 € − 6.000 € = 6.000 € × 12 / 9 = 8.000 €, davon ein Elftel 727 €. Mit
  // sechs Monaten wären es 1.090 € (§ 47 Abs. 2 Satz 1 UStDV, Selbstprüfung #3879).
  it("Voranmeldungen vor dem Gründungsdatum: hochgerechnet ab der ersten Voranmeldung (SKR03, Ist)", async () => {
    await firma("SKR03", "ist", "2025-07-01");
    await ersteBuchung("2025-04-10", "SKR03");
    for (const month of [4, 5]) await gesendet(2025, month, -300_000);
    for (let month = 7; month <= 12; month++) await gesendet(2025, month, 200_000);
    expect(await vorschlag(2026, "2025-07-01")).toMatchObject({ vorauszahlungen: 600_000, months: 9, periods: 8, betrag: 72_700, fehlend: monate(6) });
  }, 30_000);

  // Konto im April mit einer Einlage eröffnet, tätig laut Gründungsdatum ab 01.07.2025. Haben führt April bis Juni trotzdem
  // als offen, der Nutzer meldet dreimal 0 €. In der Summe steckt davon nichts: 12.000 € aus sechs Monaten mit Tätigkeit ×
  // 12 / 6 = 24.000 €, davon ein Elftel 2.181 €, wie ohne die Nullmeldungen (§ 47 Abs. 2 UStDV, Review Runde 2 #3879).
  it("Nullmeldungen vor dem Gründungsdatum: weiter hochgerechnet ab dem Gründungsdatum (SKR03, Ist)", async () => {
    await firma("SKR03", "ist", "2025-07-01");
    await ersteBuchung("2025-04-10", "SKR03");
    expect(await zeitraum.aeltesterOffenerZeitraum("2025-07-05")).toEqual({ year: 2025, month: 4 });
    for (let month = 7; month <= 12; month++) await gesendet(2025, month, 200_000);
    const ohneNullmeldungen = { vorauszahlungen: 1_200_000, months: 6, betrag: 218_100, fehlend: [] };
    expect(await vorschlag(2026, "2025-07-01")).toMatchObject(ohneNullmeldungen);
    for (const month of [4, 5, 6]) await gesendet(2025, month, 0);
    expect(await vorschlag(2026, "2025-07-01")).toMatchObject(ohneNullmeldungen);
  }, 30_000);

  // Wechsel zu Haben zum 01.07.2025 ohne Gründungsdatum, die Voranmeldungen Januar bis Juni nachträglich vermerkt:
  // 12.000 € + 9.000 € = 21.000 €, davon ein Elftel 1.909 €. Mit sechs Monaten wären es 3.818 € (Selbstprüfung #3879).
  it("ohne Gründungsdatum, Voranmeldungen vor der ersten Buchung vermerkt: das ganze Vorjahr (SKR04, Soll)", async () => {
    await firma("SKR04", "soll", null);
    await ersteBuchung("2025-07-01", "SKR04");
    for (let month = 1; month <= 6; month++) await gesendet(2025, month, 200_000);
    for (let month = 7; month <= 12; month++) await gesendet(2025, month, 150_000);
    expect(await vorschlag(2026, null)).toMatchObject({ vorauszahlungen: 2_100_000, months: 12, periods: 12, betrag: 190_900, fehlend: [] });
  }, 30_000);

  // Tätig seit 2019, in Haben ab 02.01.2026: Von 2025 ist keine Voranmeldung da. 0 € wäre kein Vorschlag, sondern eine
  // Lücke; genannt werden nur die Zeiträume (Selbstprüfung #3879).
  it("Wechsel zu Haben zum Jahresanfang, keine Voranmeldung des Vorjahres: kein Betrag, nur die Zeiträume", async () => {
    await firma("SKR03", "soll", "2019-04-01");
    await ersteBuchung("2026-01-02", "SKR03");
    expect(await vorschlag(2026, "2019-04-01")).toMatchObject({ betrag: null, months: 12, periods: 0, fehlend: monate(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12) });
  }, 30_000);

  it("ohne Gründungsdatum, mit Eröffnungsbuchung: ein älterer Betrieb, nicht hochgerechnet", async () => {
    await firma("SKR04", "ist", null);
    await ersteBuchung("2025-07-01", "SKR04", "eroeffnung");
    for (let month = 7; month <= 12; month++) await gesendet(2025, month, 150_000);
    expect(await vorschlag(2026, null)).toMatchObject({ months: 12, betrag: 81_800, fehlend: monate(1, 2, 3, 4, 5, 6) });
  }, 30_000);

  // Wer zum Jahreswechsel von der EÜR zur Bilanz wechselt, eröffnet am 1. Januar auch Bücher, die Haben schon führt. Das ist
  // kein übernommener älterer Betrieb: Tätig war er ab der ersten Buchung, vier angefangene Monate (§ 47 Abs. 2 UStDV).
  // 11.000 € × 12 / 4 = 33.000 €, davon ein Elftel 3.000 €; mit zwölf Monaten wären es 1.000 € (Review #3879).
  it("ohne Gründungsdatum, im Folgejahr Wechsel zur Bilanz: weiter hochgerechnet ab der ersten Buchung", async () => {
    const { bilanzEntwurf, bilanzFestschreiben } = await import("../gewinnermittlung/index.ts");
    await firma("SKR03", "ist", null);
    await ersteBuchung("2025-09-15", "SKR03");
    for (const month of [9, 10, 11, 12]) await gesendet(2025, month, 275_000);
    await sql`insert into year_closings (year) values (2025)`;
    const { stand } = await bilanzEntwurf({ year: 2026, kind: "wechsel" }, "2026-01-05");
    const balances = [{ account: "1200", saldo: 100 }];
    await bilanzFestschreiben("test-user", { year: 2026, kind: "wechsel", stand, balances, corrections: [], bestaetigt: true }, "2026-01-05");
    expect(await vorschlag(2026, null)).toMatchObject({ months: 4, betrag: 300_000, fehlend: [] });
  }, 30_000);

  // Eine neue GmbH bucht versehentlich eine Eröffnung und storniert sie. Einen älteren Betrieb gibt es nicht, also auch kein
  // Vorjahr und keine fehlenden Voranmeldungen 2025 (§ 47 Abs. 3 UStDV, Review #3879).
  it("ohne Gründungsdatum, Eröffnungsbuchung storniert: kein älterer Betrieb, kein Vorschlag (GmbH, SKR04, Soll)", async () => {
    const { createManualEntry, reverseManualEntry } = await import("../buchhaltung/index.ts");
    await firma("SKR04", "soll", null);
    await sql`update company set rechtsform = 'gmbh'`;
    const lines = [
      { account: "1800", debit: 2_500_000, credit: 0 },
      { account: "9000", debit: 0, credit: 2_500_000 },
    ];
    const id = await createManualEntry("test-user", { date: "2026-01-01", description: "Eröffnung", kind: "eroeffnung", lines }, "2026-02-01");
    await reverseManualEntry("test-user", id, undefined, "2026-02-01");
    expect(await vorschlag(2026, null)).toBeNull();
  }, 30_000);

  // Eröffnung zum 01.01.2025 versehentlich gebucht und storniert, tätig erst ab September 2025: vier angefangene Monate.
  // 11.000 € × 12 / 4 = 33.000 €, davon ein Elftel 3.000 €; mit zwölf Monaten wären es 1.000 € (§ 47 Abs. 2 UStDV).
  it("ohne Gründungsdatum, Eröffnung im Vorjahr storniert: hochgerechnet ab der ersten geltenden Buchung (GmbH, SKR04, Soll)", async () => {
    const { createManualEntry, reverseManualEntry } = await import("../buchhaltung/index.ts");
    await firma("SKR04", "soll", null);
    await sql`update company set rechtsform = 'gmbh'`;
    const lines = [
      { account: "1800", debit: 2_500_000, credit: 0 },
      { account: "9000", debit: 0, credit: 2_500_000 },
    ];
    const id = await createManualEntry("test-user", { date: "2025-01-01", description: "Eröffnung", kind: "eroeffnung", lines }, "2025-09-10");
    await reverseManualEntry("test-user", id, undefined, "2025-09-10");
    await ersteBuchung("2025-09-15", "SKR04");
    for (const month of [9, 10, 11, 12]) await gesendet(2025, month, 275_000);
    expect(await vorschlag(2026, null)).toMatchObject({ months: 4, betrag: 300_000, fehlend: [] });
  }, 30_000);

  // Falsche Beträge in der Eröffnung: storniert und neu eröffnet. Die neue gilt, das Vorjahr zählt ganz: 6 × 1.500 € =
  // 9.000 €, ein Elftel 818 €. Hochgerechnet ab der ersten Buchung im Juli wären es 1.636 €.
  it("ohne Gründungsdatum, Eröffnung storniert und neu gebucht: ein älterer Betrieb, nicht hochgerechnet (GmbH, SKR03, Ist)", async () => {
    const { createManualEntry, reverseManualEntry } = await import("../buchhaltung/index.ts");
    await firma("SKR03", "ist", null);
    await sql`update company set rechtsform = 'gmbh'`;
    const eroeffnen = (betrag: number) => {
      const lines = [
        { account: "1200", debit: betrag, credit: 0 },
        { account: "9000", debit: 0, credit: betrag },
      ];
      return createManualEntry("test-user", { date: "2025-01-01", description: "Eröffnung", kind: "eroeffnung", lines }, "2025-07-10");
    };
    await reverseManualEntry("test-user", await eroeffnen(2_500_000), undefined, "2025-07-10");
    await eroeffnen(5_200_000);
    await ersteBuchung("2025-07-15", "SKR03");
    for (let month = 7; month <= 12; month++) await gesendet(2025, month, 150_000);
    expect(await vorschlag(2026, null)).toMatchObject({ months: 12, betrag: 81_800, fehlend: monate(1, 2, 3, 4, 5, 6) });
  }, 30_000);

  // Tätig ab März, erste Buchung erst am 14.05.2025, März und April mit 0 € vermerkt. Ohne Gründungsdatum ist auch eine
  // Nullmeldung ein Zeichen für den Beginn: 16.000 € × 12 / 10 = 19.200 €, davon ein Elftel 1.745 €. Ab der ersten Buchung
  // wären es acht Monate und 2.181 € (§ 47 Abs. 2 UStDV, Review Runde 3 #3879).
  it("ohne Gründungsdatum, Nullmeldungen vor der ersten Buchung: hochgerechnet ab der ersten Voranmeldung (SKR04, Soll)", async () => {
    await firma("SKR04", "soll", null);
    await ersteBuchung("2025-05-14", "SKR04");
    for (const month of [3, 4]) await gesendet(2025, month, 0);
    for (let month = 5; month <= 12; month++) await gesendet(2025, month, 200_000);
    expect(await vorschlag(2026, null)).toMatchObject({ vorauszahlungen: 1_600_000, months: 10, periods: 10, betrag: 174_500, fehlend: [] });
  }, 30_000);

  // In Haben ab 01.01.2026 mit Eröffnung, am selben Tag schon eine weitere Buchung; vermerkt sind Juli bis Dezember 2025.
  // Die Bücher beginnen trotzdem mit der Eröffnung: 9.000 €, ein Elftel 818 €. Hochgerechnet von sechs Monaten wären es
  // 1.636 €, und Januar bis Juni fehlten ohne Hinweis (Review Runde 3 #3879).
  it("ohne Gründungsdatum, weitere Buchung am Tag der Eröffnung: ein älterer Betrieb, nicht hochgerechnet (GmbH, SKR03, Ist)", async () => {
    const { createManualEntry } = await import("../buchhaltung/index.ts");
    await firma("SKR03", "ist", null);
    await sql`update company set rechtsform = 'gmbh'`;
    const lines = [
      { account: "1200", debit: 2_500_000, credit: 0 },
      { account: "9000", debit: 0, credit: 2_500_000 },
    ];
    await createManualEntry("test-user", { date: "2026-01-01", description: "Eröffnung", kind: "eroeffnung", lines }, "2026-01-05");
    await ersteBuchung("2026-01-01", "SKR03");
    for (let month = 7; month <= 12; month++) await gesendet(2025, month, 150_000);
    expect(await vorschlag(2026, null)).toMatchObject({ months: 12, betrag: 81_800, fehlend: monate(1, 2, 3, 4, 5, 6) });
  }, 30_000);

  it("Gründung im Jahr selbst: kein Vorschlag, es zählen die zu erwartenden Vorauszahlungen (§ 47 Abs. 3 UStDV)", async () => {
    await firma("SKR03", "soll", "2026-02-01");
    await ersteBuchung("2025-12-15", "SKR03");
    expect(await vorschlag(2026, "2026-02-01")).toBeNull();
  }, 30_000);

  // 2025 vierteljährlich, 2026 monatlich; in Haben ab Juli, gesendet sind das 3. und 4. Quartal. Es fehlen das 1. und 2.
  // Quartal, nicht zwölf Monate (§ 18 Abs. 2 Satz 1 UStG). 2 × 4.500 € = 9.000 €, ein Elftel 818 € (Review #2789).
  it("Vorjahr vierteljährlich: fehlend sind die Quartale nach der Einstellung des Vorjahres", async () => {
    await firma("SKR04", "soll", "2019-04-01");
    await sql`update vat_frequencies set frequency = 'vierteljaehrlich' where year = 2025`;
    await ersteBuchung("2025-07-01", "SKR04");
    await gesendet(2025, 43, 450_000);
    await gesendet(2025, 44, 450_000);
    expect(await vorschlag(2026, "2019-04-01")).toMatchObject({
      months: 12,
      periods: 2,
      betrag: 81_800,
      fehlend: [
        { year: 2025, month: 41 },
        { year: 2025, month: 42 },
      ],
    });
  }, 30_000);

  // Tätig seit 2019, bis heute Kleinunternehmer und erst jetzt regelbesteuert: Für 2025 war keine Voranmeldung abzugeben
  // (zeitraumZaehlt, #2103), es fehlt also keine (Review #2789).
  it("Kleinunternehmer im Vorjahr: keine fehlenden Voranmeldungen", async () => {
    await firma("SKR03", "ist", "2019-04-01", true);
    await sql`update company set kleinunternehmer = false`;
    await ersteBuchung("2025-03-01", "SKR03");
    expect(await vorschlag(2026, "2019-04-01")).toMatchObject({ months: 12, vorauszahlungen: 0, periods: 0, betrag: 0, fehlend: [] });
  }, 30_000);
});

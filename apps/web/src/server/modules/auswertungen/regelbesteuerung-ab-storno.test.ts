import type { Kontenrahmen } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";
import { kleinunternehmerStand } from "./test-umsatz-stand.ts";

describe.skipIf(!testDatabaseUrl)("Regelbesteuerung nach Storno und Neuerfassung (#2842)", () => {
  let sql: postgres.Sql;
  const actor = "test:stornopaare";
  const heute = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
  const jahr = Number(heute.slice(0, 4)) - 1;
  const januar = `${jahr}-01-01`;
  const februar = `${jahr}-02-01`;
  const konten = {
    SKR03: { privat: "1800", aufwand: "4900", steuerpflichtig: "8400" },
    SKR04: { privat: "2100", aufwand: "6300", steuerpflichtig: "4400" },
  };

  beforeAll(async () => {
    sql = await setupTestDb();
  }, 30_000);
  afterAll(async () => {
    await sql?.end();
  });
  beforeEach(async () => {
    await leeren(sql)`truncate document_cancellations, documents, journal_lines, journal_entries, invoices, invoice_number_counters,
      contact_versions, contacts, vat_returns, company, seals, audit_log, audit_chain cascade`;
  });

  async function firma(kontenrahmen: Kontenrahmen = "SKR03", versteuerung: "ist" | "soll" = "ist") {
    const { companySchema, loadCompany } = await import("../stammdaten/company.ts");
    const { saveCompany } = await import("./settings-guard.ts");
    const input = companySchema.parse({
      ...(await loadCompany()),
      name: "Testfirma",
      strasse: "Musterstraße 1",
      plz: "93047",
      ort: "Regensburg",
      email: "firma@example.test",
      steuernummer: "198/113/10010",
      bundesland: "BY",
      iban: "DE89370400440532013000",
      kleinunternehmer: true,
      kontenrahmen,
      versteuerung,
    });
    await saveCompany(actor, input, heute);
    return (ab: string | null = januar) => saveCompany(actor, { ...input, kleinunternehmer: false, regelbesteuerungAb: ab }, heute);
  }

  const ohneApp = (ab = januar) =>
    sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      await tx`update company set kleinunternehmer = false, regelbesteuerung_ab = ${ab} where id = 1`;
    });

  async function entnahme(kr: Kontenrahmen, date: string, mitSteuer = false) {
    const { createManualEntry } = await import("../buchhaltung/index.ts");
    const k = konten[kr];
    return createManualEntry(
      actor,
      {
        date,
        description: "Private Nutzung der Werkstatt",
        lines: [
          { account: k.privat, debit: 11_900, credit: 0 },
          { account: mitSteuer ? k.steuerpflichtig : k.aufwand, debit: 0, credit: 11_900, taxCode: mitSteuer ? "USt19" : null },
        ],
      },
      heute,
    );
  }

  async function rechnung(datum: string, leistung = datum, taxTreatment: "kleinunternehmer" | "regulaer" = "kleinunternehmer") {
    const { createContact } = await import("../stammdaten/index.ts");
    const { createDraft, finalizeInvoice } = await import("../rechnungen/index.ts");
    const { id: contactId } = await createContact(actor, {
      kundennummer: "",
      name: "Nordwerk GmbH",
      strasse: "Hafenstraße 5",
      plz: "20457",
      ort: "Hamburg",
      land: "DE",
      email: "kunde@example.test",
      ustId: "",
      iban: "",
      leitwegId: "",
      defaultFormat: null,
    });
    const entwurf = await createDraft(actor, {
      contactId,
      issueDate: datum,
      serviceFrom: leistung,
      serviceTo: leistung,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      taxTreatment,
      lines: [{ description: "Beratung", quantity: 1000, unit: "Psch.", unitPrice: 20_000, taxRate: taxTreatment === "regulaer" ? 1900 : 0 }],
    });
    return finalizeInvoice(actor, entwurf.id, kleinunternehmerStand);
  }

  it.each([
    ["SKR03", "ist"],
    ["SKR03", "soll"],
    ["SKR04", "ist"],
    ["SKR04", "soll"],
  ] as const)(
    "%s, %s: Nur die Neuerfassung zählt ab Januar in Voranmeldung und EÜR",
    async (kr, art) => {
      const wechseln = await firma(kr, art);
      const belege = await import("../belege/index.ts");
      const { reverseManualEntry } = await import("../buchhaltung/index.ts");
      const { cancelInvoice } = await import("../rechnungen/index.ts");
      const { computeVatFigures, aeltesterOffenerZeitraum } = await import("../umsatzsteuer/index.ts");
      const { listFristen } = await import("../finanzamt/index.ts");
      const { euerForYear } = await import("./reports.ts");

      const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 1, 2, 3]);
      const { id } = await belege.uploadDocument(actor, { bytes, filename: "software.jpg" });
      const beleg = mitKontierung({
        supplierName: "Software GmbH",
        supplierUstId: "",
        invoiceNumber: "R-1",
        documentDate: januar,
        dueDate: null,
        category: "software",
        payment: "privat",
        note: "",
        amounts: [{ taxRate: 1900, net: 5_000, tax: 950 }],
      });
      await belege.updateDocument(actor, id, beleg);
      await belege.bookDocument(actor, id);
      await belege.cancelDocument(actor, id, {}, februar);
      await reverseManualEntry(actor, await entnahme(kr, januar));
      const original = await rechnung(januar);
      await cancelInvoice(actor, original.id, februar);

      await wechseln();
      const neu = await belege.reenterDocument(actor, id);
      // „Neu erfassen“ kopiert auch den bisherigen Vorsteueranteil von 0 %.
      await belege.updateDocument(actor, neu, { ...beleg, vorsteuerAnteil: 10_000 });
      await belege.bookDocument(actor, neu);
      await entnahme(kr, januar, true);
      expect(await aeltesterOffenerZeitraum(heute)).toMatchObject({ year: jahr, month: 1 });
      expect((await listFristen(februar)).map((f) => f.id)).toContain(`ustva-${jahr}-01`);
      expect(await computeVatFigures({ year: jahr, month: 1 })).toMatchObject({ kz81: 10_000, tax81: 1_900, kz66: 950, kz48: 0 });
      expect(await computeVatFigures({ year: jahr, month: 2 })).toMatchObject({ kz48: 0 });
      const euer = await euerForYear(jahr);
      const zeile = (key: string) => [...euer.einnahmen, ...euer.ausgaben].find((z) => z.key === key)?.amount ?? 0;
      expect(zeile("einnahmenKleinunternehmer")).toBe(0);
      expect(zeile("einnahmenSteuerpflichtig")).toBe(10_000);
      expect(zeile("vereinnahmteUst")).toBe(1_900);
      expect(zeile("ausgabe:software")).toBe(5_000);
      expect(zeile("vorsteuer")).toBe(950);
      expect(euer.gewinn).toBe(5_950);
      expect(await sql`select * from haben_integrity_problems()`).toEqual([]);
    },
    60_000,
  );

  it("eine frühere offene Buchung bestimmt den frühesten Tag, auch an der App vorbei", async () => {
    const wechseln = await firma();
    const { reverseManualEntry } = await import("../buchhaltung/index.ts");
    await entnahme("SKR03", januar);
    await reverseManualEntry(actor, await entnahme("SKR03", februar));
    await expect(wechseln()).rejects.toThrow(`Frühestens möglich ist der 02.01.${jahr}`);
    await expect(ohneApp()).rejects.toThrow("schon gebucht");
    const ab = `${jahr}-01-02`;
    await ohneApp(ab);
    expect(await sql`select regelbesteuerung_ab::text as ab from company`).toEqual([{ ab }]);
  });

  it("der früheste Tag trennt auch überlappende Rechnungen und Stornos nicht", async () => {
    const wechseln = await firma();
    const { cancelInvoice } = await import("../rechnungen/index.ts");
    const erste = await rechnung(januar);
    const zweite = await rechnung(`${jahr}-01-15`);
    await cancelInvoice(actor, erste.id, `${jahr}-01-31`);
    await cancelInvoice(actor, zweite.id, februar);
    await entnahme("SKR03", januar);

    await expect(wechseln()).rejects.toThrow(`Frühestens möglich ist der 02.02.${jahr}`);
    await expect(ohneApp(`${jahr}-01-02`)).rejects.toThrow("schon gebucht");
    await expect(ohneApp(februar)).rejects.toThrow("schon gebucht");
    await wechseln(`${jahr}-02-02`);
  }, 30_000);

  it("eine Gegenbuchung nach dem Stichtag zu einer vorher gemeldeten Buchung sperrt auch allein", async () => {
    const wechseln = await firma();
    const { reverseManualEntry } = await import("../buchhaltung/index.ts");
    const id = await entnahme("SKR03", januar);
    await sql`insert into vat_returns (year, month, status) values (${jahr}, 1, 'sent')`;
    await reverseManualEntry(actor, id, undefined, februar);
    await expect(wechseln(februar)).rejects.toThrow(`Frühestens möglich ist der 02.02.${jahr}`);
    await expect(ohneApp(februar)).rejects.toThrow("schon gebucht");
  });

  it("eine Gegenbuchung ohne vollständigen Ausgleich sperrt weiter", async () => {
    const wechseln = await firma();
    const original = await entnahme("SKR03", januar);
    // Die Gegenbuchung gleicht nur 100 statt 119 Euro aus. Der Fremdschlüssel lässt das zu.
    await sql.begin(async (tx) => {
      await tx`select set_config('haben.actor', ${actor}, true)`;
      const [gegen] = await tx`insert into journal_entries (date, description, source_type, source_id, kontenrahmen, reverses_id)
        select ${februar}, 'Gegenbuchung', source_type, source_id, kontenrahmen, id from journal_entries where id = ${original} returning id`;
      await tx`insert into journal_lines (entry_id, account, debit, credit) values
        (${gegen!.id}, '1800', 0, 10000), (${gegen!.id}, '4900', 10000, 0)`;
      await tx`update journal_entries set locked_at = now() where id = ${gegen!.id}`;
    });
    await expect(wechseln()).rejects.toThrow("eine Buchung");
    await expect(ohneApp()).rejects.toThrow("schon gebucht");
  });

  it("ein Stornoentwurf lässt die festgeschriebene Rechnung stehen", async () => {
    const wechseln = await firma();
    const { createDraft } = await import("../rechnungen/index.ts");
    const original = await rechnung(januar);
    await createDraft(
      actor,
      {
        contactId: original.contactId,
        issueDate: februar,
        serviceFrom: januar,
        serviceTo: januar,
        paymentTermDays: 0,
        format: "zugferd",
        note: "",
        taxTreatment: "kleinunternehmer",
        lines: [{ description: "Beratung", quantity: 1000, unit: "Psch.", unitPrice: -20_000, taxRate: 0 }],
      },
      { kind: "storno", correctsId: original.id },
    );
    await expect(wechseln()).rejects.toThrow("festgehalten");
    await expect(ohneApp()).rejects.toThrow("schon gebucht");
  });

  it("nur ein festgeschriebenes Storno gibt die Rechnung samt ihren Journalbuchungen frei", async () => {
    await firma();
    const { cancelInvoice } = await import("../rechnungen/index.ts");
    const original = await rechnung(januar);
    await expect(ohneApp()).rejects.toThrow("schon gebucht");
    await cancelInvoice(actor, original.id, februar);
    await expect(ohneApp(februar)).rejects.toThrow("schon gebucht");
    await ohneApp();
    // Nach dem rückwirkenden Wechsel war die Januarleistung kein steuerfreier Umsatz (§ 19 Abs. 1 UStG).
    const { computeVatFigures } = await import("../umsatzsteuer/index.ts");
    const anfang = await computeVatFigures({ year: jahr, month: 1 });
    const ende = await computeVatFigures({ year: jahr, month: 2 });
    expect([anfang.kz48, ende.kz48]).toEqual([0, 0]);
  });

  it("bei einem auf Mitte Januar verschobenen Wechsel zählt die Leistung vom 1. Januar wieder in Kz 48", async () => {
    const wechseln = await firma("SKR04", "soll");
    const { cancelInvoice } = await import("../rechnungen/index.ts");
    const { computeVatFigures } = await import("../umsatzsteuer/index.ts");
    const original = await rechnung(januar);
    await cancelInvoice(actor, original.id, februar);
    await wechseln(januar);
    await wechseln(`${jahr}-01-15`);

    // Nach der Berichtigung war die Leistung vor dem Wechsel, ihr Monat aber schon mit Voranmeldung (#2851).
    const anfang = await computeVatFigures({ year: jahr, month: 1 });
    const ende = await computeVatFigures({ year: jahr, month: 2 });
    expect([anfang.kz48, ende.kz48]).toEqual([20_000, -20_000]);
  });

  it("eine Leistung vor dem Wechsel und eine gesendete Voranmeldung bleiben geschützt", async () => {
    const wechseln = await firma();
    const { cancelInvoice } = await import("../rechnungen/index.ts");
    const original = await rechnung(februar, januar);
    await cancelInvoice(actor, original.id, februar);
    await expect(wechseln(februar)).rejects.toThrow("festgehalten");
    await expect(ohneApp(februar)).rejects.toThrow("schon gebucht");
    await sql`insert into vat_returns (year, month, status) values (${jahr}, 41, 'sent')`;
    await expect(wechseln()).rejects.toThrow("eine gesendete Voranmeldung");
    await expect(ohneApp()).rejects.toThrow("schon gebucht");
  });

  it.each([
    ["App", false],
    ["Datenbank", false],
    ["App", true],
    ["Datenbank", true],
  ] as const)("%s: Ein vollständiges Stornopaar ab dem bisherigen Wechsel erlaubt das Verschieben (Tag angegeben: %s)", async (weg, angegeben) => {
    const { wechseltageSetzen } = await import("../../db/test-protokoll.ts");
    const { cancelInvoice } = await import("../rechnungen/index.ts");
    const wechseln = await firma();
    await wechseln(angegeben ? januar : null);
    const [ku, regel] = await sql`select id from kleinunternehmer_changes order by id`;
    await wechseltageSetzen(sql, { [ku!.id]: `${jahr - 1}-01-01`, [regel!.id]: januar });

    // Ab dem 1. Januar liegen beide im Zeitraum, ab dem 15. Januar nur das Storno.
    const tag = `${jahr}-01-05`;
    const original = await rechnung(tag, tag, "regulaer");
    await cancelInvoice(actor, original.id, februar);
    const neu = `${jahr}-01-15`;
    await (weg === "App" ? wechseln(neu) : ohneApp(neu));
    expect(await sql`select regelbesteuerung_ab::text as ab from company`).toEqual([{ ab: neu }]);
  });
});

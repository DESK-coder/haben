import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

/*
 * Vorschläge bestätigen (#1440), die übrigen Wege: Rechnung, Beleg und die einfachen Arten buchen beim Bestätigen
 * dasselbe wie das Zuordnen von Hand, in beiden Kontenrahmen und bei Soll- und Ist-Versteuerung.
 */

const COMPANY_IBAN = "DE89370400440532013000";
const CUSTOMER_IBAN = "DE02100100100006820101";

type Zeile = [date: string, name: string, purpose: string, amount: string];

function dkbCsv(rows: Zeile[]) {
  const header = `"Girokonto";"DE12 1203 0000 1234 5678 90"\n""\n`;
  const columns = `"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)";"Gläubiger-ID";"Mandatsreferenz";"Kundenreferenz"\n`;
  const body = rows
    .map(([date, name, purpose, amount]) =>
      [
        date,
        date,
        "Gebucht",
        amount.startsWith("-") ? "Testfirma" : name,
        amount.startsWith("-") ? name : "Testfirma",
        purpose,
        amount.startsWith("-") ? "Ausgang" : "Eingang",
        CUSTOMER_IBAN,
        amount,
        "",
        "",
        "",
      ]
        .map((c) => `"${c}"`)
        .join(";"),
    )
    .join("\n");
  return { bytes: new TextEncoder().encode(`﻿${header}${columns}${body}\n`), filename: "auszug.csv" };
}

const VARIANTEN = [
  ["SKR03", "soll"],
  ["SKR04", "ist"],
] as const;

describe.skipIf(!testDatabaseUrl)("Vorschläge bestätigen: Rechnung, Beleg, einfache Arten (Postgres)", () => {
  let bank: typeof import("./index.ts");
  let bestaetigen: typeof import("./bestaetigen.ts");
  let invoices: typeof import("../rechnungen/index.ts");
  let contacts: typeof import("../stammdaten/contacts.ts");
  let documents: typeof import("../belege/index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let folge = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("./index.ts");
    bestaetigen = await import("./bestaetigen.ts");
    invoices = await import("../rechnungen/index.ts");
    contacts = await import("../stammdaten/contacts.ts");
    documents = await import("../belege/index.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function firma(kontenrahmen: string, versteuerung: string) {
    await leeren(sql)`truncate write_offs, allocations, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries,
      invoice_lines, invoices, invoice_number_counters, contact_versions, contacts, documents, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen,
                                   payment_term_days, rechtsform, kleinunternehmer)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '198/113/10010',
              'DE123456789', 'BY', ${COMPANY_IBAN}, ${versteuerung}, ${kontenrahmen}, 14, 'einzelunternehmen', false)`;
  }

  const idVon = async (purpose: string) => (await sql<{ id: string }[]>`select id from bank_transactions where purpose = ${purpose}`)[0]!.id;
  const alleBuchungen = async () => new Set((await sql<{ id: string }[]>`select id from journal_entries`).map((r) => r.id));
  async function neueZeilen(vorher: Set<string>) {
    const rows = await sql<{ id: string; zeilen: string }[]>`
      select e.id, string_agg(l.account || ':' || l.debit || ':' || l.credit, ' ' order by l.account, l.debit, l.credit) as zeilen
        from journal_entries e join journal_lines l on l.entry_id = e.id where e.source_type = 'allocation' group by e.id`;
    return rows.filter((r) => !vorher.has(r.id)).map((r) => r.zeilen);
  }
  async function vorschlag(purpose: string) {
    const konten = await bank.listAccounts();
    const rows = await bank.listTransactions(
      konten.map((k) => k.id),
      "offen",
      "",
    );
    const { mitHinweisen } = await import("./umsatzauswahl.ts");
    const mit = await mitHinweisen(rows, await bank.openItems(), await bank.ownAccounts(), konten);
    return mit.find((r) => r.purpose === purpose)?.bestaetigung ?? null;
  }

  /** Bestätigen bucht, danach dasselbe von Hand: beide Buchungen müssen übereinstimmen */
  async function gegenProbe(bestaetigt: string, vonHand: () => Promise<void>) {
    const vorher = await alleBuchungen();
    await bestaetigen.bestaetigeVorschlaege(actor, [await idVon(bestaetigt)]);
    const a = await neueZeilen(vorher);
    const dazwischen = await alleBuchungen();
    await vonHand();
    const b = await neueZeilen(dazwischen);
    expect(a.length).toBeGreaterThan(0);
    expect(a).toEqual(b);
  }

  it.each(VARIANTEN)("Rechnung bestätigen bucht wie Zuordnen von Hand (%s, %s-Versteuerung)", async (kontenrahmen, versteuerung) => {
    await firma(kontenrahmen, versteuerung);
    const kunde = await contacts.createContact(actor, {
      kundennummer: "",
      name: "Nordwerk Software GmbH",
      strasse: "Hafenstraße 5",
      plz: "20457",
      ort: "Hamburg",
      land: "DE",
      email: "buchhaltung@nordwerk.example",
      ustId: "",
      iban: CUSTOMER_IBAN,
      leitwegId: "",
      defaultFormat: null,
    });
    const rechnung = async () => {
      const defaults = await invoices.newDraftDefaults("2026-09-25");
      const draft = await invoices.createDraft(actor, {
        ...defaults,
        contactId: kunde.id,
        format: "zugferd",
        lines: [{ description: "Leistungen September", quantity: 1000, unit: "Psch.", unitPrice: 100_000, taxRate: 1900 }],
      });
      return invoices.finalizeInvoice(actor, draft.id, kleinunternehmerStand);
    };
    const eins = await rechnung();
    const zwei = await rechnung();
    await bank.importStatement(
      actor,
      dkbCsv([
        ["03.10.26", "Nordwerk Software GmbH", `RE ${eins.number}`, "1.190,00"],
        ["04.10.26", "Nordwerk Software GmbH", `RE ${zwei.number}`, "1.190,00"],
      ]),
      null,
    );
    expect(await vorschlag(`RE ${eins.number}`)).toMatchObject({
      text: `Rechnung ${eins.number}`,
      input: { kind: "invoice", invoiceId: eins.id, amount: 119_000 },
    });
    await gegenProbe(`RE ${eins.number}`, async () => {
      await bank.allocate(actor, { kind: "invoice", transactionId: await idVon(`RE ${zwei.number}`), invoiceId: zwei.id, amount: 119_000 });
    });
    expect((await invoices.listInvoices("2026-12-31")).filter((i) => i.open === 0)).toHaveLength(2);
  });

  it.each(VARIANTEN)("Beleg bestätigen bucht wie Zuordnen von Hand (%s, %s-Versteuerung)", async (kontenrahmen, versteuerung) => {
    await firma(kontenrahmen, versteuerung);
    const beleg = async (nummer: string) => {
      folge++;
      const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, folge % 256, 37]);
      const { id } = await documents.uploadDocument(actor, { bytes, filename: `beleg-${folge}.jpg` });
      await documents.updateDocument(
        actor,
        id,
        mitKontierung({
          supplierName: "Codewerk Lizenzen GmbH",
          supplierUstId: "",
          invoiceNumber: nummer,
          documentDate: "2026-09-15",
          dueDate: null,
          category: "software",
          payment: "bank",
          note: "",
          amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
        }),
      );
      await documents.bookDocument(actor, id);
      return id;
    };
    const eins = await beleg("L-1001");
    const zwei = await beleg("L-1002");
    await bank.importStatement(
      actor,
      dkbCsv([
        ["20.09.26", "Codewerk Lizenzen GmbH", "L-1001", "-119,00"],
        ["21.09.26", "Codewerk Lizenzen GmbH", "L-1002", "-119,00"],
      ]),
      null,
    );
    expect(await vorschlag("L-1001")).toMatchObject({ text: expect.stringMatching(/^Beleg /), input: { kind: "document", documentId: eins, amount: -119_00 } });
    await gegenProbe("L-1001", async () => {
      await bank.allocate(actor, { kind: "document", transactionId: await idVon("L-1002"), documentId: zwei, amount: -119_00 });
    });
  });

  it.each([
    ["spende", "-50,00", -50_00, "Spendenverein Beispiel e.V."],
    ["gebuehren", "-4,90", -4_90, "Beispielbank AG"],
    ["zinsertrag", "12,30", 12_30, "Beispielbank AG"],
    ["mahnerloes", "15,00", 15_00, "Zahlungsverzug Kunde GmbH"],
    ["mahngebuehrGezahlt", "-3,00", -3_00, "Codewerk Lizenzen GmbH"],
    ["verzugszinsGezahlt", "-1,25", -1_25, "Codewerk Lizenzen GmbH"],
  ] as const)("%s: gelernt, bestätigen bucht wie Zuordnen von Hand (SKR03, soll)", async (kind, betrag, cents, name) => {
    await firma("SKR03", "soll");
    await bank.importStatement(
      actor,
      dkbCsv([
        ["13.10.26", name, "Eins", betrag],
        ["14.10.26", name, "Zwei", betrag],
        ["15.10.26", name, "Drei", betrag],
        ["16.10.26", name, "Vier", betrag],
      ]),
      null,
    );
    for (const purpose of ["Eins", "Zwei"]) await bank.allocate(actor, { kind, transactionId: await idVon(purpose), amount: cents });
    expect(await vorschlag("Drei")).toMatchObject({ input: { kind, amount: cents } });
    await gegenProbe("Drei", async () => {
      await bank.allocate(actor, { kind, transactionId: await idVon("Vier"), amount: cents });
    });
  });

  it.each(VARIANTEN)("bestätigt passende PayPal-Zahlungen zusammen wie Zuordnen ohne Gebühren (%s, %s)", async (kontenrahmen, versteuerung) => {
    await firma(kontenrahmen, versteuerung);
    const kunde = await contacts.createContact(actor, {
      kundennummer: "",
      name: "Nordwerk Software GmbH",
      strasse: "Hafenstraße 5",
      plz: "20457",
      ort: "Hamburg",
      land: "DE",
      email: "buchhaltung@nordwerk.example",
      ustId: "",
      iban: CUSTOMER_IBAN,
      leitwegId: "",
      defaultFormat: null,
    });
    const rechnungen = [];
    for (let i = 0; i < 6; i++) {
      const draft = await invoices.createDraft(actor, {
        ...(await invoices.newDraftDefaults("2026-09-25")),
        contactId: kunde.id,
        format: "zugferd",
        lines: [{ description: "Leistungen September", quantity: 1000, unit: "Psch.", unitPrice: i === 4 ? 1_000 : 100_000, taxRate: 1900 }],
      });
      rechnungen.push(await invoices.finalizeInvoice(actor, draft.id, kleinunternehmerStand));
    }

    const konto = await bank.createProviderAccount(actor, { name: "PayPal", provider: "paypal" });
    const csv = [
      "Datum,Name,Typ,Status,Währung,Brutto,Gebühr,Netto,Transaktionscode,Rechnungsnummer",
      ...rechnungen.slice(0, 4).map(({ number }, i) => {
        const betraege = i === 3 ? '"800,00","-20,00","780,00"' : '"1.190,00","-20,00","1.170,00"';
        return `0${i + 3}.10.2026,Nordwerk Software GmbH,Website-Zahlung,Abgeschlossen,EUR,${betraege},PP${i + 1},${number}`;
      }),
      '07.10.2026,Nordwerk Software GmbH,Rückzahlung,Abgeschlossen,EUR,"-1.190,00","11,90","-1.178,10",PP5,',
      `08.10.2026,Nordwerk Software GmbH,Rückbuchung einer Rückbelastung,Abgeschlossen,EUR,"11,90","0,00","11,90",PP6,${rechnungen[4]!.number}`,
      '09.10.2026,PayPal,Bankgutschrift auf PayPal-Konto,Abgeschlossen,EUR,"11,90","0,00","11,90",PP7,',
      '10.10.2026,Unbekannt,Website-Zahlung,Abgeschlossen,EUR,"11,90","0,00","11,90",PP8,',
      `11.10.2026,Nordwerk Software GmbH,Website-Zahlung,Abgeschlossen,EUR,"1.190,00","0,00","1.190,00",PP9,${rechnungen[5]!.number}`,
    ].join("\n");
    expect(await bank.importStatement(actor, { bytes: new TextEncoder().encode(csv), filename: "paypal.csv" }, konto.id)).toMatchObject({ added: 14 });
    const zwecke = rechnungen.map(({ number }, i) => `Website-Zahlung · ${number} · PP${i + 1}`);
    const [eins, zwei, einzeln, teilbetrag] = zwecke as [string, string, string, string];
    expect(await vorschlag(eins)).toMatchObject({ input: { kind: "invoice", invoiceId: rechnungen[0]!.id, amount: 119_000 } });
    expect(await vorschlag(zwei)).toMatchObject({ input: { kind: "invoice", invoiceId: rechnungen[1]!.id, amount: 119_000 } });
    expect(await vorschlag(teilbetrag)).toBeNull();
    expect((await bank.transactionDetail(await idVon(teilbetrag)))?.suggestions).toContainEqual(
      expect.objectContaining({ item: expect.objectContaining({ id: rechnungen[3]!.id }), amount: 80_000 }),
    );
    expect(await vorschlag("Gebühr · PP5")).toBeNull();
    expect(await vorschlag(`Rückbuchung einer Rückbelastung · ${rechnungen[4]!.number} · PP6`)).toBeNull();
    expect(await vorschlag("Bankgutschrift auf PayPal-Konto · PP7")).toBeNull();
    expect(await vorschlag("Website-Zahlung · PP8")).toBeNull();

    const wiederzuordnung = `Website-Zahlung · ${rechnungen[5]!.number} · PP9`;
    const transactionId = await idVon(wiederzuordnung);
    const invoiceId = rechnungen[5]!.id;
    expect(await vorschlag(wiederzuordnung)).toMatchObject({ input: { kind: "invoice", invoiceId, amount: 119_000 } });
    for (const amount of [50_000, 69_000]) {
      await bank.allocate(actor, { kind: "invoice", transactionId, invoiceId, amount });
    }
    const urspruenge = await sql<{ id: string }[]>`select id from allocations where transaction_id = ${transactionId}`;
    expect(urspruenge).toHaveLength(2);
    for (const { id } of urspruenge) await bank.reverseAllocation(actor, id, "2026-10-12");
    expect(await vorschlag(wiederzuordnung)).toBeNull();

    const vorher = await alleBuchungen();
    await bestaetigen.bestaetigeVorschlaege(actor, [await idVon(eins), await idVon(zwei)]);
    const sammelbuchungen = await neueZeilen(vorher);
    const danach = await alleBuchungen();
    await bank.allocate(actor, { kind: "invoice", transactionId: await idVon(einzeln), invoiceId: rechnungen[2]!.id, amount: 119_000 });
    const einzelbuchungen = await neueZeilen(danach);
    expect(einzelbuchungen).toHaveLength(1);
    expect(sammelbuchungen).toEqual([...einzelbuchungen, ...einzelbuchungen]);
    expect((await invoices.listInvoices("2026-12-31")).filter((i) => i.open === 0)).toHaveLength(3);
    const offen = await bank.listTransactions([konto.id], "offen", "");
    expect(offen.filter((u) => u.purpose.startsWith("Gebühr") && u.amount < 0).map((u) => u.open)).toEqual([-2_000, -2_000, -2_000, -2_000]);
    expect(offen.find((u) => u.purpose === teilbetrag)?.open).toBe(80_000);
  });

  it("englische PayPal-Bankgutschrift bleibt trotz betragsgleichem Beleg offen", async () => {
    await firma("SKR03", "soll");
    folge++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, folge % 256, 37]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: "gutschrift.jpg" });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Codewerk Lizenzen GmbH",
        supplierUstId: "",
        invoiceNumber: "GS-2026-04",
        documentDate: "2026-02-12",
        dueDate: null,
        category: "software",
        payment: "bank",
        note: "",
        erstattetBezahltes: true,
        amounts: [{ taxRate: 1900, net: -587, tax: -112 }],
      }),
    );
    await documents.bookDocument(actor, id);
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id, type: "document", open: 699 }));

    const konto = await bank.createProviderAccount(actor, { name: "PayPal", provider: "paypal" });
    const csv = [
      "Date,Time,TimeZone,Name,Type,Status,Currency,Gross,Fee,Net,Transaction ID,Balance,Balance Impact",
      "12/02/2026,09:14:02,CET,Example Shipping Ltd,Express Checkout Payment,Completed,EUR,-6.99,0.00,-6.99,2BB00000BB0000002,-6.99,Debit",
      "12/02/2026,09:14:02,CET,,Bank Deposit to PP Account ,Pending,EUR,6.99,0.00,6.99,3CC00000CC0000003,0.00,Credit",
    ].join("\n");
    expect(await bank.importStatement(actor, { bytes: new TextEncoder().encode(csv), filename: "paypal.csv" }, konto.id)).toMatchObject({ added: 2 });
    const zweck = "Bank Deposit to PP Account · 3CC00000CC0000003";
    await expect(bestaetigen.bestaetigeVorschlaege(actor, [await idVon(zweck)])).rejects.toThrow(/nichts gebucht/);
    expect(await vorschlag(zweck)).toBeNull();
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id, type: "document", open: 699 }));
  });

  it("PayPal-Cashback bleibt trotz betragsgleichem Beleg offen", async () => {
    await firma("SKR03", "soll");
    folge++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, folge % 256, 37]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: "gutschrift.jpg" });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Codewerk Lizenzen GmbH",
        supplierUstId: "",
        invoiceNumber: "GS-2026-04",
        documentDate: "2026-02-12",
        dueDate: null,
        category: "software",
        payment: "bank",
        note: "",
        erstattetBezahltes: true,
        amounts: [{ taxRate: 1900, net: -587, tax: -112 }],
      }),
    );
    await documents.bookDocument(actor, id);
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id, type: "document", open: 699 }));

    const konto = await bank.createProviderAccount(actor, { name: "PayPal", provider: "paypal" });
    const { classify, paypalBatch, paypalStatement, paypalEventOf } = await import("@haben/import");
    const { withActor } = await import("../../db/actor.ts");
    const klassifiziert = classify(
      [
        {
          id: "3CC00000CC0000003",
          eventCode: "T0014",
          initiated: "2026-02-12T09:14:02+01:00",
          status: "S",
          amount: 699,
          currency: "EUR",
          fee: 0,
          feeCurrency: null,
        },
      ],
      { dateFrom: "2026-02-12", dateTo: "2026-02-12", zone: "Europe/Berlin" },
    );
    const batch = paypalBatch({
      externalAccountId: "PAYPALTEST",
      classified: klassifiziert,
      dateFrom: "2026-02-12",
      dateTo: "2026-02-12",
      fetchedAt: "2026-02-13T16:00:00+01:00",
      fetchId: "cashback",
    });
    const statement = paypalStatement(klassifiziert.entries);
    expect(
      await withActor(actor, (tx) =>
        bank.storeBatch(
          tx,
          {
            batch,
            statement,
            eventOf: paypalEventOf(new Set(batch.movements.map(bank.eventKey))),
            binding: { provider: "paypal", externalAccountId: "PAYPALTEST", accountKind: "psp" },
            source: { filename: "PayPal Abruf", sha256: "cashback" },
          },
          konto.id,
        ),
      ),
    ).toMatchObject({ added: 1 });
    const zweck = "Rebate payment or cash back with a payment · 3CC00000CC0000003";

    await expect(bestaetigen.bestaetigeVorschlaege(actor, [await idVon(zweck)])).rejects.toThrow(/nichts gebucht/);
    expect(await vorschlag(zweck)).toBeNull();
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id, type: "document", open: 699 }));
  });

  it.each([
    ["T0003", "Preapproved payment from a user for a recurring bill"],
    ["T0022", "PayPal Seller Profiles"],
  ])("PayPal-API bestätigt die passende Kundenbewegung %s", async (eventCode, type) => {
    await firma("SKR03", "soll");
    const kunde = await contacts.createContact(actor, {
      kundennummer: "",
      name: "Nordwerk Software GmbH",
      strasse: "Hafenstraße 5",
      plz: "20457",
      ort: "Hamburg",
      land: "DE",
      email: "buchhaltung@nordwerk.example",
      ustId: "",
      iban: CUSTOMER_IBAN,
      leitwegId: "",
      defaultFormat: null,
    });

    const draft = await invoices.createDraft(actor, {
      ...(await invoices.newDraftDefaults("2026-09-25")),
      contactId: kunde.id,
      format: "zugferd",
      lines: [{ description: "Leistungen September", quantity: 1000, unit: "Psch.", unitPrice: 100_000, taxRate: 1900 }],
    });
    const rechnung = await invoices.finalizeInvoice(actor, draft.id, kleinunternehmerStand);
    if (!rechnung.number) throw new Error("Die Testrechnung hat keine Rechnungsnummer.");
    const konto = await bank.createProviderAccount(actor, { name: "PayPal", provider: "paypal" });
    const { classify, paypalBatch, paypalStatement, paypalEventOf } = await import("@haben/import");
    const { withActor } = await import("../../db/actor.ts");
    const klassifiziert = classify(
      [
        {
          id: "3CC00000CC0000003",
          eventCode,
          initiated: "2026-10-12T09:14:02+01:00",
          status: "S",
          amount: 119_000,
          currency: "EUR",
          fee: -2_000,
          feeCurrency: "EUR",
          invoiceId: rechnung.number,
          payerName: "Nordwerk Software GmbH",
        },
      ],
      { dateFrom: "2026-10-12", dateTo: "2026-10-12", zone: "Europe/Berlin" },
    );
    const batch = paypalBatch({
      externalAccountId: `PAYPAL${eventCode}`,
      classified: klassifiziert,
      dateFrom: "2026-10-12",
      dateTo: "2026-10-12",
      fetchedAt: "2026-10-13T16:00:00+01:00",
      fetchId: "recurring",
    });
    const statement = paypalStatement(klassifiziert.entries);
    expect(
      await withActor(actor, (tx) =>
        bank.storeBatch(
          tx,
          {
            batch,
            statement,
            eventOf: paypalEventOf(new Set(batch.movements.map(bank.eventKey))),
            binding: { provider: "paypal", externalAccountId: `PAYPAL${eventCode}`, accountKind: "psp" },
            source: { filename: "PayPal Abruf", sha256: "recurring" },
          },
          konto.id,
        ),
      ),
    ).toMatchObject({ added: 2 });

    const zweck = `${type} · ${rechnung.number} · 3CC00000CC0000003`;
    const id = await idVon(zweck);
    expect((await bank.transactionDetail(id))?.suggestions).toContainEqual(
      expect.objectContaining({ item: expect.objectContaining({ id: rechnung.id }), amount: 119_000 }),
    );
    await bestaetigen.bestaetigeVorschlaege(actor, [id]);
    expect((await invoices.listInvoices("2026-12-31")).find((i) => i.id === rechnung.id)?.open).toBe(0);
  });

  it("Etsy-Guthabenausgleich bleibt trotz betragsgleichem Beleg offen", async () => {
    await firma("SKR03", "soll");
    folge++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, folge % 256, 37]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: "gutschrift.jpg" });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Codewerk Lizenzen GmbH",
        supplierUstId: "",
        invoiceNumber: "GS-2026-04",
        documentDate: "2022-10-02",
        dueDate: null,
        category: "software",
        payment: "bank",
        note: "",
        erstattetBezahltes: true,
        amounts: [{ taxRate: 1900, net: -556, tax: -106 }],
      }),
    );
    await documents.bookDocument(actor, id);
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id, type: "document", open: 662 }));

    const konto = await bank.createProviderAccount(actor, { name: "Etsy", provider: "etsy" });
    const csv = [
      "Datum,Art,Titel,Info,Währung,Betrag,Gebühren & Steuern,Netto,Steuerdetails",
      '"02. October 2022",Zahlung,"Gebühr für Rückerstattung 2618701358",,EUR,€6.62,--,€6.62,--',
    ].join("\n");
    expect(await bank.importStatement(actor, { bytes: new TextEncoder().encode(csv), filename: "etsy.csv" }, konto.id)).toMatchObject({ added: 1 });
    const zweck = "Zahlung · Gebühr für Rückerstattung 2618701358";
    const transactionId = await idVon(zweck);
    await expect(bestaetigen.bestaetigeVorschlaege(actor, [transactionId])).rejects.toThrow(/nichts gebucht/);
    // Vor #1313 trug diese Exportzeile die rohe Art „Zahlung“. Auch vorhandene Umsätze dieser Form bleiben offen.
    const [alt] = await sql<{ id: string }[]>`
      insert into bank_transactions (bank_account_id, import_id, booking_date, amount, currency, purpose, type, dedup_hash)
      select bank_account_id, import_id, booking_date, amount, currency, purpose, 'Zahlung', ${crypto.randomUUID()}
      from bank_transactions where id = ${transactionId} returning id`;
    await expect(bestaetigen.bestaetigeVorschlaege(actor, [alt!.id])).rejects.toThrow(/nichts gebucht/);
    expect(await vorschlag(zweck)).toBeNull();
    expect(await bank.openItems()).toContainEqual(expect.objectContaining({ id, type: "document", open: 662 }));
  });

  it("eine Ausgabe mit Beleg auf dem Konto eines Zahlungsdienstleisters bleibt bestätigbar", async () => {
    await firma("SKR03", "soll");
    folge++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, folge % 256, 37]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `beleg-${folge}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Codewerk Lizenzen GmbH",
        supplierUstId: "",
        invoiceNumber: "L-2001",
        documentDate: "2026-09-15",
        dueDate: null,
        category: "software",
        payment: "bank",
        note: "",
        amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
      }),
    );
    await documents.bookDocument(actor, id);
    await bank.importStatement(actor, dkbCsv([["20.09.26", "Codewerk Lizenzen GmbH", "L-2001", "-119,00"]]), null);
    await sql`update bank_accounts set purpose = 'zahlungsdienstleister', provider = 'paypal', ledger_index = 1, iban = null`;
    expect(await vorschlag("L-2001")).toMatchObject({ input: { kind: "document", documentId: id, amount: -119_00 } });
  });
});

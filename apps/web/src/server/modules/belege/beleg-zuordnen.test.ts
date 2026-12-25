import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import type { DocumentInput } from "./beleg-schema.ts";
import { mitKontierung } from "./test-kontierung.ts";

/* „Buchen und zuordnen“ auf der Seite des Belegs (#3876), das Beispiel aus dem Issue. Daten erfunden. */
describe.skipIf(!testDatabaseUrl)("Beleg buchen und dem Bankumsatz zuordnen (Postgres, #3876)", () => {
  let bank: typeof import("../bank/index.ts");
  let documents: typeof import("./index.ts");
  let sql: postgres.Sql;
  let giro: string;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    bank = await import("../bank/index.ts");
    documents = await import("./index.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function firma(kontenrahmen: "SKR03" | "SKR04" = "SKR03", versteuerung: "ist" | "soll" = "ist", rechtsform = "einzelunternehmen") {
    await leeren(sql)`truncate document_settlements, document_cancellations, write_offs, allocations, bank_transactions, bank_imports,
      bank_accounts, journal_lines, journal_entries, document_amounts, documents, contacts, vat_returns, gbr_partners, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, iban, versteuerung, kontenrahmen, rechtsform)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY',
              'DE89370400440532013000', ${versteuerung}, ${kontenrahmen}, ${rechtsform})`;
    giro = await konto("Girokonto");
  }

  beforeEach(() => firma());

  async function konto(name: string, purpose = "geschaeft") {
    const [row] = await sql`insert into bank_accounts (name, iban, purpose) values (${name}, 'DE02120300000000202051', ${purpose}) returning id`;
    return String(row!.id);
  }

  async function umsatz({ betrag = -8560, auf = giro } = {}) {
    const schluessel = crypto.randomUUID();
    const [quelle] = await sql`insert into bank_imports (bank_account_id, filename, sha256, format, added, skipped)
      values (${auf}, 'a.csv', ${schluessel.replaceAll("-", "").repeat(2)}, 'swan', 1, 0) returning id`;
    const [row] = await sql`insert into bank_transactions (bank_account_id, import_id, booking_date, amount, counterparty_name, purpose, dedup_hash)
      values (${auf}, ${quelle!.id}, '2026-12-05', ${betrag}, 'Kartenzahlung Marktplatz', '', ${schluessel}) returning id`;
    return String(row!.id);
  }

  /** Beleg über 85,60 €, ungebucht */
  async function beleg(nummer = "F-2001", rest: Partial<DocumentInput> = {}) {
    const bytes = new TextEncoder().encode(`\u00ff${nummer}`);
    bytes.set([0xff, 0xd8, 0xff]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `${nummer}.jpg` });
    const eingabe = {
      supplierName: "Fachbuch Musterstadt",
      supplierUstId: "",
      invoiceNumber: nummer,
      documentDate: "2026-12-03",
      dueDate: null,
      category: "literatur" as const,
      payment: "bank" as const,
      note: "",
      amounts: [{ taxRate: 700, net: 8000, tax: 560 }],
    };
    await documents.updateDocument(actor, id, mitKontierung({ ...eingabe, ...rest }));
    return id;
  }

  const version = async (id: string) => {
    const [doc] = await sql<{ updated_at: string | Date }[]>`select updated_at from documents where id = ${id}`;
    return documents.belegVersion({ updatedAt: new Date(doc!.updated_at) });
  };
  const klick = async (id: string, transactionId: string, rest: { version?: string; gbrPartnerNumber?: number } = {}) =>
    documents.bookDocumentWithTransaction(actor, { id, transactionId, version: rest.version ?? (await version(id)), ...rest });

  /** Alles, was die Bücher über die Zahlung sagen, ohne IDs */
  const buecher = async () => ({
    buchungen: (
      await sql`select e.date, e.source_type, l.account, l.debit, l.credit from journal_lines l join journal_entries e on e.id = l.entry_id
        order by e.date, e.source_type, l.account, l.debit`
    ).map((zeile) => ({ ...zeile })),
    zuordnungen: (await sql`select kind, amount from allocations`).map((zeile) => ({ ...zeile })),
    belege: (await sql`select status from documents order by filename`).map((zeile) => zeile.status),
  });
  const NICHTS = { buchungen: [], zuordnungen: [] };

  const EINGABEN: [string, Partial<DocumentInput>][] = [
    ["Inland", {}],
    ["§ 13b", { reverseCharge: "eu", supplierUstId: "ATU12345675", amounts: [{ taxRate: 1900, net: 8560, tax: 0 }] }],
  ];
  describe.each([
    ["SKR03", "ist"],
    ["SKR04", "soll"],
  ] as const)("%s, %s", (kontenrahmen, versteuerung) => {
    it.each(EINGABEN)("bucht wie „Buchen“ und danach der Bankabgleich: %s", async (_, rest) => {
      await firma(kontenrahmen, versteuerung);
      const [einzeln, zahlung] = [await beleg("F-2001", rest), await umsatz()];
      await documents.bookDocument(actor, einzeln);
      await bank.allocate(actor, { kind: "document", transactionId: zahlung, documentId: einzeln, amount: -8560 });
      const erwartet = await buecher();
      expect(erwartet.zuordnungen).toEqual([{ kind: "document", amount: -8560 }]);

      await firma(kontenrahmen, versteuerung);
      await klick(await beleg("F-2001", rest), await umsatz());
      expect(await buecher()).toEqual(erwartet);
    });
  });

  it("ordnet einer Gutschrift den Eingang zu", async () => {
    const gutschrift = await beleg("G-1", { amounts: [{ taxRate: 700, net: -8000, tax: -560 }] });
    await klick(gutschrift, await umsatz({ betrag: 8560 }));
    expect((await buecher()).zuordnungen).toEqual([{ kind: "document", amount: 8560 }]);
  });

  it("zwei gleichzeitige Klicks auf denselben Umsatz: einer bucht, der andere lässt seinen Beleg ungebucht", async () => {
    const [a, b, zahlung] = [await beleg("F-2001"), await beleg("F-2002"), await umsatz()];
    const ergebnis = await Promise.allSettled([klick(a, zahlung), klick(b, zahlung)]);
    expect(ergebnis.map((e) => e.status).sort()).toEqual(["fulfilled", "rejected"]);
    const danach = await buecher();
    expect(danach.zuordnungen).toHaveLength(1);
    expect(danach.belege.toSorted()).toEqual(["gebucht", "neu"]);
  });

  it("derselbe Klick zweimal bucht einmal", async () => {
    const [id, zahlung] = [await beleg(), await umsatz()];
    const stand = await version(id);
    const ergebnis = await Promise.allSettled([klick(id, zahlung, { version: stand }), klick(id, zahlung, { version: stand })]);
    expect(ergebnis.map((e) => e.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await buecher()).zuordnungen).toHaveLength(1);
  });

  describe("bucht nichts", () => {
    it("wenn der Umsatz inzwischen zum Teil zugeordnet ist, auch wenn der Rest noch reicht", async () => {
      const [anderer, id, zahlung] = [await beleg("F-1999"), await beleg(), await umsatz({ betrag: -20_000 })];
      await documents.bookDocument(actor, anderer);
      await bank.allocate(actor, { kind: "document", transactionId: zahlung, documentId: anderer, amount: -8560 });
      const vorher = await buecher();
      await expect(klick(id, zahlung)).rejects.toThrow("Der offene Betrag hat sich inzwischen geändert");
      expect(await buecher()).toEqual(vorher);
    });

    it("wenn der Umsatz zum Teil zugeordnet ist und der offene Rest genau dem Beleg entspricht", async () => {
      const [anderer, id, zahlung] = [await beleg("F-1999"), await beleg(), await umsatz({ betrag: -17_120 })];
      await documents.bookDocument(actor, anderer);
      await bank.allocate(actor, { kind: "document", transactionId: zahlung, documentId: anderer, amount: -8560 });
      const vorher = await buecher();
      await expect(klick(id, zahlung)).rejects.toThrow("Der Umsatz ist nicht mehr ganz offen");
      expect(await buecher()).toEqual(vorher);
    });

    it.each([
      ["der Betrag des Umsatzes abweicht", { betrag: -8561 }, "Der offene Betrag hat sich inzwischen geändert"],
      ["der Umsatz ein Eingang ist", { betrag: 8560 }, "geändert|Vorzeichen"],
    ])("wenn %s", async (_, zahlung, meldung) => {
      const id = await beleg();
      await expect(klick(id, await umsatz(zahlung))).rejects.toThrow(new RegExp(meldung));
      expect(await buecher()).toEqual({ ...NICHTS, belege: ["neu"] });
    });

    it("wenn der Beleg inzwischen geändert wurde", async () => {
      const [id, zahlung] = [await beleg(), await umsatz()];
      await expect(klick(id, zahlung, { version: "2026-12-01T00:00:00.000Z" })).rejects.toThrow("zwischenzeitlich geändert");
      expect(await buecher()).toEqual({ ...NICHTS, belege: ["neu"] });
    });

    it.each([
      ["privat bezahlt", { payment: "privat" }, "Über das Geschäftskonto"],
      ["bar bezahlt", { payment: "kasse" }, "Über das Geschäftskonto"],
      ["in Fremdwährung", { currency: "USD", amounts: [{ taxRate: 0, net: 8560, tax: 0, originalNet: 9000, originalTax: 0 }] }, "Fremdwährung"],
    ] as [string, Partial<DocumentInput>, string][])("wenn der Beleg %s ist", async (_, rest, meldung) => {
      const [id, zahlung] = [await beleg("F-2001", rest), await umsatz()];
      await expect(klick(id, zahlung)).rejects.toThrow(meldung);
      expect(await buecher()).toEqual({ ...NICHTS, belege: ["neu"] });
    });

    it("wenn es den Beleg nicht mehr gibt", async () => {
      const [id, zahlung] = [await beleg(), await umsatz()];
      const stand = await version(id);
      await documents.deleteDocument(actor, id);
      await expect(klick(id, zahlung, { version: stand })).rejects.toThrow("Beleg nicht gefunden");
    });
  });

  it("GbR: Der Privatanteil gehört dem in der Rückfrage gewählten Gesellschafter", async () => {
    await firma("SKR03", "ist", "gbr");
    await sql`insert into gbr_partners (id, name) values (1, 'Alex Muster'), (2, 'Kim Beispiel')`;
    const input = mitKontierung({
      supplierName: "Fachbuch Musterstadt",
      supplierUstId: "",
      invoiceNumber: "F-2001",
      documentDate: "2026-12-03",
      dueDate: null,
      category: "literatur",
      privateShare: 50,
      payment: "bank",
      note: "",
      amounts: [{ taxRate: 700, net: 8000, tax: 560 }],
    });
    const [id, zahlung] = [await beleg(), await umsatz()];
    await documents.updateDocument(actor, id, input);
    await klick(id, zahlung, { gbrPartnerNumber: 2 });
    const [buchung] = await sql`select gbr_partner_number from journal_entries where source_type = 'document'`;
    expect(buchung!.gbr_partner_number).toBe(2);
    expect((await buecher()).zuordnungen).toHaveLength(1);
  });
});

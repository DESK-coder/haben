import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "./test-kontierung.ts";

// Haken § 24 beim neuen Auslesen (#696): applyFields hält ihn nur, solange der eigene Satz derselbe bleibt (confirmationOnSave)
const ai = vi.hoisted(() => ({ enabled: false }));
vi.mock("./extraction.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./extraction.ts")>();
  return { ...original, extractionAvailable: () => ai.enabled, extractDocument: vi.fn() };
});

describe.skipIf(!testDatabaseUrl)("Haken § 24 beim neuen Auslesen (Postgres, #696)", () => {
  let documents: typeof import("./documents.ts");
  let sql: postgres.Sql;
  const actor = "neu-auslesen";
  let seq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("./documents.ts");
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
  });

  async function confirmedDraft() {
    await leeren(sql)`truncate journal_lines, journal_entries, document_amounts, document_splits, documents, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY', 'soll', 'SKR03')`;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, ++seq, 41, 93]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `hof-${seq}.jpg` });
    await documents.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Hofladen Kramer",
        supplierUstId: "",
        invoiceNumber: `H-${seq}`,
        documentDate: "2026-09-15",
        dueDate: null,
        serviceFrom: null,
        serviceTo: null,
        category: "wareneinkauf",
        payment: "bank",
        note: "",
        reverseCharge: null,
        currency: "EUR",
        averageTaxRateApplies: true,
        averageTaxRate: 780,
        amounts: [{ taxRate: 780, net: 10_000, tax: 780 }],
      }),
    );
    return id;
  }

  async function reextract(id: string, rate: number) {
    const extraction = await import("./extraction.ts");
    vi.mocked(extraction.extractDocument).mockResolvedValueOnce({
      extraction: { source: "test" } as unknown as import("./extraction.ts").Extraction,
      fields: {
        supplierName: "Hofladen Kramer",
        supplierUstId: "",
        invoiceNumber: "H-neu",
        documentDate: "2026-09-15",
        dueDate: null,
        currency: "EUR",
        category: "wareneinkauf",
        amounts: [{ taxRate: rate, net: 10_000, tax: Math.round(((rate * 100) / 10_000) * 100) }],
        warnings: [],
      },
    });
    ai.enabled = true;
    try {
      await (await documents.queueExtraction(actor, [id], { first: true })).work;
    } finally {
      ai.enabled = false;
    }
    const doc = (await documents.getDocument(id))!;
    expect(doc.document.extractionError).toBeNull();
    expect(doc.amounts.map((a) => a.taxRate)).toEqual([rate]);
    return doc.document.averageTaxRateApplies;
  }

  it("ein anderer eigener Satz aus der neuen Auslesung (20 % statt 7,8 %) nimmt den Haken", async () => {
    const id = await confirmedDraft();
    expect(await reextract(id, 2000)).toBe(false);
  }, 60_000);

  it("derselbe eigene Satz aus der neuen Auslesung behält den Haken", async () => {
    const id = await confirmedDraft();
    expect(await reextract(id, 780)).toBe(true);
  }, 60_000);
});

import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { faelle13b } from "../auswertungen/test-13b-vorher.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

describe.skipIf(!testDatabaseUrl)("Wartende Belege mit § 13b-Teilleistungen", () => {
  let sql: postgres.Sql;
  let documents: typeof import("../belege/index.ts");
  let wartende: typeof import("./wartende-belege.ts");
  // Module einmal vorab laden: im Test kostete das Laden unter Last mehr als dessen 5 Sekunden
  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("../belege/index.ts");
    wartende = await import("./wartende-belege.ts");
  }, 60_000);
  afterAll(async () => {
    vi.useRealTimers();
    await sql?.end();
  });

  it("Fremdwährung ohne Kurs kann nicht in den Wartestatus freigegeben werden", async () => {
    await faelle13b(sql, "wartende-13b").firma();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-04-20T12:00:00Z") });
    const { id } = await documents.uploadDocument("wartende-13b", {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
      filename: "teilleistungen.jpg",
    });
    await documents.updateDocument(
      "wartende-13b",
      id,
      mitKontierung({
        supplierName: "Beispiel Cloud Ltd.",
        supplierUstId: "",
        invoiceNumber: "T-1",
        documentDate: "2026-04-05",
        dueDate: null,
        serviceFrom: "2026-01-01",
        serviceTo: "2026-03-31",
        category: "software",
        teilleistungen13b: true,
        payment: "bank",
        note: "",
        reverseCharge: "eu",
        currency: "USD",
        exchangeRate: null,
        amounts: [{ taxRate: 1900, net: 0, tax: 0, originalNet: 30_000, originalTax: 0 }],
      }),
    );
    await expect(documents.bookDocument("wartende-13b", id)).rejects.toThrow(/Teilleistungen in Fremdwährung/);
    expect((await documents.getDocument(id))?.document.status).toBe("neu");
    for (const month of [1, 2, 3, 4]) {
      expect(await wartende.wartendeBelegeImZeitraum({ year: 2026, month })).toEqual([]);
    }
  });
});

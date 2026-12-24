import type { DocumentInput } from "../belege/beleg-schema.ts";
import { describe, expect, it } from "vitest";
import { testDatabaseUrl } from "../../test-db.ts";
import { actor, firma, umgebung, umsatz } from "./test-korrektur-ausbuchung.ts";

type Position = { category: string; taxRate: number; net: number };

const faelle = (["SKR03", "SKR04"] as const).flatMap((kontenrahmen) => (["ist", "soll"] as const).map((versteuerung) => ({ kontenrahmen, versteuerung })));

describe.skipIf(!testDatabaseUrl)("EÜR: Reihenfolge der Ausgleiche eines Tages (Postgres)", () => {
  const u = umgebung();

  async function beleg(positionen: Position[], angaben: Partial<DocumentInput> = {}) {
    const documents = await import("../belege/index.ts");
    u.zaehler += 1;
    const { id } = await documents.uploadDocument(actor, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x73, u.zaehler % 256, Math.floor(u.zaehler / 256)]),
      filename: `rang-${u.zaehler}.jpg`,
    });
    await documents.updateDocument(actor, id, {
      supplierName: "Bürohaus Beispiel GmbH",
      supplierUstId: "",
      invoiceNumber: `R-${u.zaehler}`,
      documentDate: "2025-11-03",
      dueDate: null,
      payment: "bank",
      note: "",
      amounts: positionen.map((p) => ({ taxRate: p.taxRate, net: p.net, tax: Math.round((p.net * p.taxRate) / 10_000) })),
      positions: positionen,
      ...angaben,
    } as DocumentInput);
    await documents.bookDocument(actor, id);
    return id;
  }

  it.each(faelle)(
    "Zahlung, Verrechnung und Aufhebung am selben Tag: Die Gegenprobe geht auf, $kontenrahmen, $versteuerung",
    async (fall) => {
      await firma(u, fall);
      const asset = { name: "Server", kind: "edv" as const, method: "linear" as const, usefulLifeMonths: 36 };
      const id = await beleg([{ category: "anlage", taxRate: 1900, net: 100_000 }], { asset } as Partial<DocumentInput>);
      const gutschrift = await beleg([{ category: "software", taxRate: 0, net: -39_667 }]);
      const { bookDepreciation } = await import("../buchhaltung/assets.ts");
      for (const jahr of [2025, 2026]) await bookDepreciation(actor, jahr, `${jahr}-12-31`);
      const tag = "2026-02-10";
      const transactionId = await umsatz(u, -39_667, tag);
      await u.bank.allocate(actor, { kind: "document", transactionId, documentId: id, amount: -39_667 });
      const [zahlung] = await u.sql`select id from allocations where transaction_id = ${transactionId}`;
      const { settleDocuments } = await import("../bank/verrechnung.ts");
      await settleDocuments(actor, { documentId: id, counterDocumentId: gutschrift, amount: 39_667, date: tag, note: "Gutschrift" });
      await u.bank.reverseAllocation(actor, zahlung!.id as string, tag);
      const { abweichungen, euerAbgleich } = await import("./abgleich.ts");
      expect(abweichungen((await euerAbgleich(2026)).zeilen)).toEqual([]);
    },
    60_000,
  );
});

import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "./test-kontierung.ts";

/*
 * Verweis eines Privatanteils auf seine Ausgangsposition (#1975, document_splits.parent_id) auf den Wegen, die
 * Positionen neu schreiben: erneut speichern, löschen, duplizieren, nach dem Storno neu erfassen; dazu der CHECK an einer
 * Position ohne Kategorie und eine Lücke in den Plätzen. Telefon und Internet auf einer Rechnung zu 19 %, vom Internet ein
 * Anteil privat abgespalten. Aus dem TDD-Review von #2172.
 */

describe.skipIf(!testDatabaseUrl)("Privatanteil mit Verweis beim Neuschreiben (Postgres)", () => {
  let documents: typeof import("./documents.ts");
  let duplizieren: typeof import("./duplizieren.ts");
  let cancellation: typeof import("./cancellation.ts");
  let positionenModul: typeof import("./positionen.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let fileSeq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("./documents.ts");
    duplizieren = await import("./duplizieren.ts");
    cancellation = await import("./cancellation.ts");
    positionenModul = await import("./positionen.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function reset(kontenrahmen: "SKR03" | "SKR04") {
    await leeren(sql)`truncate document_cancellations, write_offs, allocations, bank_transactions, bank_imports, bank_accounts, cash_entries,
      journal_lines, journal_entries, document_splits, document_amounts, documents, recurring_documents, year_closings, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen, kleinunternehmer)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY', 'soll', ${kontenrahmen}, false)`;
  }

  type Eingabe = Parameters<typeof documents.updateDocument>[2];

  const position = (category: string, net: number, parentId: number | null = null) => ({
    category,
    ownAccountId: null,
    taxRate: 1900,
    net,
    description: "",
    parentId,
  });

  /** Internet 40,00 € (davon 25 % = 10,00 € privat abgespalten, Rest 30,00 €), Telefon 20,00 € */
  const positionen = [position("internet", 3_000), position("privatentnahme", 1_000, 1), position("telefon", 2_000)];

  const eingabe = (fall: Partial<Eingabe>) =>
    ({
      supplierName: "Telekom Deutschland GmbH",
      supplierUstId: "",
      invoiceNumber: `TK-R-${fileSeq}`,
      documentDate: "2026-09-15",
      dueDate: null,
      category: null,
      payment: "bank",
      note: "",
      privateShare: 0,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      amounts: [{ taxRate: 1900, net: 6_000, tax: 1_140 }],
      ...fall,
    }) as Eingabe;

  const datei = () => {
    fileSeq++;
    return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x52, fileSeq % 256, Math.floor(fileSeq / 256), 91]);
  };

  async function beleg(fall: Partial<Eingabe>) {
    const { id } = await documents.uploadDocument(actor, {
      bytes: datei(),
      filename: `review-${fileSeq}.jpg`,
    });
    await documents.updateDocument(actor, id, mitKontierung(eingabe(fall)));
    return id;
  }

  const geladen = async (id: string) => (await documents.getDocument(id))!.positionen.map(({ category, net, parentId }) => [category, net, parentId ?? null]);

  const erwartet = [
    ["internet", 3_000, null],
    ["privatentnahme", 1_000, 1],
    ["telefon", 2_000, null],
  ];

  for (const kontenrahmen of ["SKR03", "SKR04"] as const) {
    it(`${kontenrahmen}: CHECK lehnt einen Verweis an einer Position ohne Kategorie ab (der Anteil ist immer privatentnahme)`, async () => {
      await reset(kontenrahmen);
      const id = await beleg({ positions: positionen } as Partial<Eingabe>);
      // Telefon (Platz 3) hat noch keinen Anteil; der eindeutige Index greift hier also nicht
      const [telefon] = await sql<{ id: string }[]>`select id from document_splits where document_id = ${id} and position = 3`;
      await expect(
        sql`insert into document_splits (document_id, position, category, tax_rate, net, tax, parent_id)
          values (${id}, 9, null, 1900, 1, 0, ${telefon!.id})`,
      ).rejects.toThrow(/document_splits_parent_id_entnahme|Privatentnahme|Entnahme/);
    });

    it(`${kontenrahmen}: Erneutes Speichern und Löschen eines Entwurfs mit Verweis gehen durch`, async () => {
      await reset(kontenrahmen);
      const id = await beleg({ positions: positionen } as Partial<Eingabe>);
      await documents.updateDocument(
        actor,
        id,
        mitKontierung(
          eingabe({
            positions: positionen,
            note: "zweimal",
          } as Partial<Eingabe>),
        ),
      );
      expect(await geladen(id)).toEqual(erwartet);
      await documents.deleteDocument(actor, id);
      expect(await sql`select 1 from document_splits where document_id = ${id}`).toHaveLength(0);
    });

    it(`${kontenrahmen}: Duplikat eines Belegs mit abgespaltenem Privatanteil behält den Verweis`, async () => {
      await reset(kontenrahmen);
      const id = await beleg({ positions: positionen } as Partial<Eingabe>);
      expect(await geladen(id)).toEqual(erwartet);
      const kopie = await duplizieren.duplicateDocument(actor, id, {
        bytes: datei(),
        filename: "kopie.jpg",
      });
      expect(kopie.duplicate).toBe(false);
      expect(await geladen(kopie.id)).toEqual(erwartet);
    });

    it(`${kontenrahmen}: Neu erfassen nach dem Storno behält den Verweis`, async () => {
      await reset(kontenrahmen);
      const id = await beleg({ positions: positionen } as Partial<Eingabe>);
      await documents.bookDocument(actor, id);
      await cancellation.cancelDocument(actor, id, { reason: "falscher Lieferant" }, "2026-10-05");
      const neu = await cancellation.reenterDocument(actor, id);
      expect(await geladen(neu)).toEqual(erwartet);
    });

    it(`${kontenrahmen}: eine Lücke in den Plätzen verschiebt den Verweis beim Neuschreiben nicht`, async () => {
      await reset(kontenrahmen);
      const id = await beleg({
        positions: [position("telefon", 2_000), position("internet", 3_000), position("privatentnahme", 1_000, 2)],
      } as Partial<Eingabe>);
      // An der App vorbei gelöscht: übrig bleiben die Plätze 2 und 3, der Anteil verweist auf Platz 2 der Datenbank
      await sql`delete from document_splits where document_id = ${id} and position = 1`;
      const gelesen = await positionenModul.loadPositionen(id);
      expect(gelesen.map(({ category, parentId }) => [category, parentId])).toEqual([
        ["internet", null],
        ["privatentnahme", 1],
      ]);
      const { withActor } = await import("../../db/actor.ts");
      await withActor(actor, (tx) => positionenModul.schreibePositionen(tx, id, positionenModul.ohnePlatz(gelesen)));
      const zeilen = await sql<{ category: string; ziel: string | null }[]>`
        select s.category, z.category as ziel from document_splits s left join document_splits z on z.id = s.parent_id
         where s.document_id = ${id} order by s.position`;
      expect(zeilen.map((z) => [z.category, z.ziel])).toEqual([
        ["internet", null],
        ["privatentnahme", "internet"],
      ]);
    });
  }
});

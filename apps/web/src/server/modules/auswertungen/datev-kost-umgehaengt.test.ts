import { parseDatevBuchungsstapel } from "@haben/import";
import { describe, expect, it } from "vitest";
import { testDatabaseUrl } from "../../test-db.ts";
import { actor, draftInput, firma, umgebung } from "./test-korrektur-ausbuchung.ts";
import { kleinunternehmerStand } from "./test-umsatz-stand.ts";

/*
 * Hängt eine Korrektur Erlös von einer Kostenstelle auf keine um oder umgekehrt, stand er im DATEV-Stapel weiter bei der alten
 * (#3991). Verglichen wird der Erlös je Kostenstelle im Stapel mit dem Journal, vor und nach dem Storno.
 */

type Position = { netto: number; satz: 1900 | 700; kost?: "PV" };
type Dimension = "kost1" | "kost2";
type Buchungszeile = { konto: string; kost: string; betrag: number };

describe.skipIf(!testDatabaseUrl)("DATEV-Stapel nach dem Umhängen einer Kostenstelle (Postgres)", () => {
  const u = umgebung();

  async function kostenstelle(dimension: Dimension) {
    const [vorhanden] = await u.sql<{ id: string }[]>`select id from cost_centers where dimension = ${dimension} and code = 'PV'`;
    const { createCostCenter } = await import("../kostenstellen/index.ts");
    return vorhanden?.id ?? createCostCenter(actor, { dimension, code: "PV", name: "Photovoltaik" });
  }

  async function beleg(dimension: Dimension, datum: string, positionen: Position[], correctsId?: string) {
    const input = draftInput(u, positionen, { datum });
    const id = await kostenstelle(dimension);
    const lines = input.lines.map((line, i) => ({ ...line, ...(positionen[i]!.kost ? { [`${dimension}Id`]: id } : {}) }));
    const draft = await u.invoices.createDraft(
      actor,
      { ...input, serviceFrom: "2026-09-01", lines },
      correctsId ? { kind: "korrektur", correctsId } : undefined,
    );
    return u.invoices.finalizeInvoice(actor, draft.id, kleinunternehmerStand);
  }

  /** Haben-Saldo eines Kontos je Kostenstelle, ohne Nullen */
  function jeKostenstelle(gesucht: string, zeilen: Buchungszeile[]) {
    const summen = new Map<string, number>();
    for (const { konto, kost, betrag } of zeilen) {
      if (konto === gesucht) summen.set(`${konto} ${kost}`, (summen.get(`${konto} ${kost}`) ?? 0) + betrag);
    }
    return Object.fromEntries([...summen].filter(([, betrag]) => betrag !== 0).sort());
  }

  const journal = (dimension: Dimension) =>
    u.sql<Buchungszeile[]>`select account as konto, coalesce(${u.sql(dimension)}, 'ohne') as kost, (credit - debit)::int as betrag from journal_lines`;

  async function saetze() {
    await u.sql`update company set datev_berater_nr = '29098', datev_mandant_nr = '55003'`;
    const { datevExport } = await import("./datev-export.ts");
    return parseDatevBuchungsstapel((await datevExport(2026)).bytes).bookings;
  }

  /** Die Kennung eines DATEV-Satzes gilt für Konto und Gegenkonto */
  async function stapel(dimension: Dimension): Promise<Buchungszeile[]> {
    return (await saetze()).flatMap((satz) => {
      const kost = (dimension === "kost1" ? satz.costCenter1 : satz.costCenter2) || "ohne";
      const betrag = satz.side === "S" ? satz.amount : -satz.amount;
      return [
        { konto: satz.account, kost, betrag: -betrag },
        { konto: satz.contraAccount, kost, betrag },
      ];
    });
  }

  const UMHAENGUNGEN: { richtung: string; rechnung: Position[]; korrektur: Position[]; ergebnis: string }[] = [
    {
      richtung: "auf keine",
      rechnung: [{ netto: 100_000, satz: 1900, kost: "PV" }],
      korrektur: [
        { netto: -100_000, satz: 1900, kost: "PV" },
        { netto: 90_000, satz: 1900 },
      ],
      ergebnis: "ohne",
    },
    {
      richtung: "nachgetragen",
      rechnung: [{ netto: 100_000, satz: 1900 }],
      korrektur: [
        { netto: -100_000, satz: 1900 },
        { netto: 90_000, satz: 1900, kost: "PV" },
      ],
      ergebnis: "PV",
    },
  ];
  const FIRMEN = [
    { kontenrahmen: "SKR03", versteuerung: "soll", rechtsform: "einzelunternehmen", dimension: "kost1", erloes: "8400" },
    { kontenrahmen: "SKR04", versteuerung: "ist", rechtsform: "einzelunternehmen", dimension: "kost2", erloes: "4400" },
    { kontenrahmen: "SKR03", versteuerung: "ist", rechtsform: "gmbh", dimension: "kost2", erloes: "8400" },
    { kontenrahmen: "SKR04", versteuerung: "soll", rechtsform: "gmbh", dimension: "kost1", erloes: "4400" },
  ] as const;

  it.each(FIRMEN.flatMap((f) => UMHAENGUNGEN.map((h) => ({ ...f, ...h }))))(
    "$richtung, $kontenrahmen, $versteuerung, $rechtsform, $dimension: wie im Journal, nach dem Storno nichts übrig",
    async ({ rechnung, korrektur, ergebnis, dimension, erloes, ...art }) => {
      await firma(u, art);
      const { id } = await beleg(dimension, "2026-09-01", rechnung);
      await beleg(dimension, "2026-09-10", korrektur, id);

      const erwartet = { [`${erloes} ${ergebnis}`]: 90_000 };
      expect(jeKostenstelle(erloes, await journal(dimension))).toEqual(erwartet);
      expect(jeKostenstelle(erloes, await stapel(dimension))).toEqual(erwartet);

      await u.invoices.cancelInvoice(actor, id, "2026-10-12");
      expect(jeKostenstelle(erloes, await journal(dimension))).toEqual({});
      expect(jeKostenstelle(erloes, await stapel(dimension))).toEqual({});
    },
    60_000,
  );

  it.each([
    { kontenrahmen: "SKR03", gwg: "0480", werbung: "4600" },
    { kontenrahmen: "SKR04", gwg: "0670", werbung: "6600" },
  ] as const)(
    "Eingangsbeleg mit Hardware ohne und Erstattung mit Kostenstelle, $kontenrahmen",
    async ({ kontenrahmen, gwg, werbung }) => {
      await firma(u, { kontenrahmen, versteuerung: "soll" });
      const documents = await import("../belege/index.ts");
      const { id } = await documents.uploadDocument(actor, {
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 39, 91, kontenrahmen === "SKR03" ? 3 : 4]),
        filename: "hardware.jpg",
      });
      const position = { taxRate: 1900 as const, assetNumber: null };
      await documents.updateDocument(actor, id, {
        supplierName: "Muster GmbH",
        supplierUstId: "",
        invoiceNumber: "ER-1",
        documentDate: "2026-05-04",
        dueDate: null,
        payment: "bank",
        note: "",
        asset: null,
        amounts: [],
        positions: [
          { ...position, category: "hardware", net: 50_000, description: "Monitor" },
          { ...position, category: "werbung", taxRate: 0, net: -40_000, description: "Erstattung", kost1Id: await kostenstelle("kost1") },
        ],
      });
      await documents.bookDocument(actor, id);

      const zeilen = await stapel("kost1");
      expect(jeKostenstelle(gwg, zeilen)).toEqual({ [`${gwg} ohne`]: -50_000 });
      expect(jeKostenstelle(werbung, zeilen)).toEqual({ [`${werbung} PV`]: 40_000 });
    },
    60_000,
  );

  it("Abschreibung eines GWG mit Kostenstelle bleibt ein Satz: Das GWG-Konto ist dort Bestand, nicht Aufwand", async () => {
    await firma(u, { kontenrahmen: "SKR03", versteuerung: "soll" });
    const { bookDepreciation, createAsset } = await import("../buchhaltung/index.ts");
    await createAsset(actor, {
      name: "Monitor",
      kind: "edv",
      method: "gwg",
      acquisitionDate: "2026-01-01",
      cost: 50_000,
      usefulLifeMonths: null,
      openingDate: "2026-01-01",
      openingBookValue: 50_000,
      disposalDate: null,
      note: "",
      kost1Id: await kostenstelle("kost1"),
    });
    await bookDepreciation(actor, 2026, "2026-12-05");

    const abschreibung = (await saetze()).filter((satz) => satz.costCenter1);
    expect(abschreibung.map((satz) => [satz.account, satz.contraAccount, satz.amount, satz.costCenter1])).toEqual([["4855", "0480", 50_000, "PV"]]);
  }, 60_000);
});

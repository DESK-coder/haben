import { strFromU8, unzipSync } from "fflate";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";

/* Die Spalte „Art“ der rechnungen.csv nennt neben Abschlag und Schluss auch die übernommene Gutschrift (#3744) */
describe.skipIf(!testDatabaseUrl)("Übernommene Gutschrift im Jahresarchiv (Postgres, #3744)", () => {
  let sql: postgres.Sql;
  const actor = "test:gutschrift";

  beforeAll(async () => {
    sql = await setupTestDb();
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  it("rechnungen.csv nennt die Belegart", async () => {
    const rechnungen = await import("../rechnungen/index.ts");
    const contacts = await import("../stammdaten/contacts.ts");
    const { exportYear } = await import("./export.ts");
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen)
      values (1, 'Erika Mustermann', 'Lindenstraße 12', '10969', 'Berlin', 'rechnung@mustermann.example', '+49 30 1234567', '13/345/67890',
              'DE123456789', 'BE', 'DE89370400440532013000', 'soll', 'SKR03')`;
    const kunde = { kundennummer: "", name: "Printshop Nord GmbH", strasse: "Hafenweg 3", plz: "20457", ort: "Hamburg", land: "DE", email: "" };
    const { id: contactId } = await contacts.createContact(actor, { ...kunde, ustId: "", iban: "", leitwegId: "", defaultFormat: null });
    for (const [art, number] of [
      ["gutschrift", "GS-2026-12"],
      ["rechnung", "SHOP-1042"],
    ] as const) {
      const angaben = { art, number, issueDate: "2026-10-02", dueDate: "2026-10-16", contactId, taxes: [{ rate: 1900, net: 10_000, tax: 1_900 }] };
      await rechnungen.adoptForeignInvoice(actor, angaben as never, new TextEncoder().encode(`%PDF-1.7\n% ${number}\n`), kleinunternehmerStand);
    }
    const chunks: Uint8Array[] = [];
    for await (const chunk of exportYear(2026, new Date("2026-12-01T10:00:00Z"))) chunks.push(chunk);
    const csv = strFromU8(unzipSync(Buffer.concat(chunks))["rechnungen/rechnungen.csv"]!);
    const arten = Object.fromEntries(
      csv
        .trim()
        .split(/\r?\n/)
        .slice(1)
        .map((zeile) => zeile.split(";").map((feld) => feld.replace(/^"|"$/g, "")))
        .map(([number, art]) => [number, art]),
    );
    expect(arten).toEqual({ "GS-2026-12": "Gutschrift", "SHOP-1042": "Rechnung" });
  });
});

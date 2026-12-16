import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { dkbCsv } from "./test-kontoauszug.ts";

describe.skipIf(!testDatabaseUrl)("Steuerfreie Direktbuchungen (#3053)", () => {
  let bank: typeof import("./index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  let verzeichnis: string;

  beforeAll(async () => {
    verzeichnis = mkdtempSync(join(tmpdir(), "haben-direktbelege-"));
    vi.stubEnv("DOCUMENTS_DIR", verzeichnis);
    sql = await setupTestDb();
    bank = await import("./index.ts");
  }, 30_000);
  afterAll(async () => {
    await sql?.end();
    if (verzeichnis) rmSync(verzeichnis, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    await leeren(
      sql,
    )`truncate allocations, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries, vat_returns, annual_submissions, year_closings, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, kontenrahmen, versteuerung)
      values (1, 'Nordlicht', 'Hafenallee 3', '28217', 'Bremen', 'rechnung@example.com', '60/145/12345', 'HB', 'SKR03', 'ist')`;
    await bank.importStatement(actor, dkbCsv([["06.01.26", "Hafen GmbH", "Abrechnung", "250,00"]]), null);
  });

  async function umsatz() {
    return (await sql<{ id: string }[]>`select id from bank_transactions`)[0]!.id;
  }

  function teil(amount: number, ancillary: boolean) {
    return {
      kind: "kategorie" as const,
      amount,
      kategorie: {
        kategorie: "steuerfrei",
        steuersatz: 0,
        exemption: { number: "8", letter: "a" },
        serviceDate: "2025-12-19",
        ancillary,
        fullPaymentAmount: amount,
      },
    };
  }

  it.each([
    [240, false, { kz48Zeile49: 250_00, kz48Zeile49Vorschrift: "4 Nr. 9 a" }],
    [287, true, { kz48Zeile47: 250_00, kz48Zeile47Nummern: "9 a" }],
  ] as const)("Kz %i nennt nach Aufhebung und Neuzuordnung nur die berichtigte Vorschrift", async (_, hilfsumsatz, erwartet) => {
    const { ustYear } = await import("../jahreserklaerung/ust-erklaerung.ts");
    const transactionId = await umsatz();
    const zahlung = teil(250_00, hilfsumsatz);
    const kategorie = { ...zahlung.kategorie, serviceDate: "2026-01-05" };
    await bank.allocate(actor, { transactionId, ...zahlung, kategorie });
    const [buchung] = (await bank.transactionDetail(transactionId))!.allocations;
    await bank.reverseAllocation(actor, buchung!.id, "2026-02-01");
    await bank.allocate(actor, { transactionId, ...zahlung, kategorie: { ...kategorie, exemption: { number: "9", letter: "a" } } });
    expect((await ustYear(2026)).figures).toMatchObject(erwartet);
  });

  it.each([
    ["SKR03", "ist", "einzelunternehmen"],
    ["SKR04", "soll", "gmbh"],
  ] as const)("%s, %s, %s: trennt Hilfs- und Hauptumsatz im Leistungsjahr und bei der Aufhebung", async (rahmen, art, form) => {
    await sql`update company set kontenrahmen = ${rahmen}, versteuerung = ${art}, rechtsform = ${form}`;
    const { ustYear } = await import("../jahreserklaerung/ust-erklaerung.ts");
    const transactionId = await umsatz();
    await bank.allocateSplit(actor, { transactionId, parts: [teil(150_00, true), teil(100_00, false)] });
    const leistung = await ustYear(2025);
    expect(leistung.kz48Gesperrt).toEqual([]);
    expect(leistung.figures).toMatchObject({ kz48Zeile47: 150_00, kz48Zeile47Nummern: "8 a", kz48Zeile49: 100_00, kz48Zeile49Vorschrift: "4 Nr. 8 a" });
    const [buchung] = (await bank.transactionDetail(transactionId))!.allocations;
    await bank.reverseAllocation(actor, buchung!.id, "2026-02-01");
    const aufhebung = await ustYear(2026);
    expect(aufhebung.kz48Gesperrt).toEqual([]);
    expect(aufhebung.figures).toMatchObject({ kz48Zeile47: -150_00, kz48Zeile47Nummern: "8 a", kz48Zeile49: -100_00, kz48Zeile49Vorschrift: "4 Nr. 8 a" });
  });

  it("unterscheidet gleich hohe Teile für die Belegzuordnung nach Haupt- und Hilfsumsatz", async () => {
    const transactionId = await umsatz();
    await bank.allocateSplit(actor, { transactionId, parts: [teil(125_00, true), teil(125_00, false)] });
    const teile = (await bank.transactionDetail(transactionId))!.allocations;
    const [hilfsumsatz] = await sql`select id from allocations where tax_exemption->>'ancillary' = 'true'`;
    expect(teile.find((a) => a.id === hilfsumsatz!.id)?.kategorieLabel).toContain("Hilfsumsatz");
    expect(teile.find((a) => a.id !== hilfsumsatz!.id)?.kategorieLabel).toContain("Hauptumsatz");
  });

  it("sperrt einen abgeschlossenen Leistungszeitraum trotz offenem Zahlungsjahr und rollt die ganze Aufteilung zurück", async () => {
    await sql`insert into year_closings (year) values (2025)`;
    await expect(bank.allocateSplit(actor, { transactionId: await umsatz(), parts: [{ kind: "privat", amount: 100_00 }, teil(150_00, true)] })).rejects.toThrow(
      /2025.*abgeschlossen/,
    );
    expect(await sql`select id from allocations`).toEqual([]);
    expect(await sql`select id from journal_entries`).toEqual([]);
  });

  it("wendet bei Oktoberbeginn die Abschlusssperre bis 30. September an und lässt den 1. Oktober zu", async () => {
    await sql`update company set wirtschaftsjahr_beginn = 10, rechtsform = 'gmbh'`;
    await sql`insert into year_closings (year) values (2025)`;
    const transactionId = await umsatz();
    const zahlung = teil(250_00, false);
    const buchen = (serviceDate: string) => bank.allocate(actor, { transactionId, ...zahlung, kategorie: { ...zahlung.kategorie, serviceDate } });
    await expect(buchen("2024-12-19")).rejects.toThrow(/2025.*abgeschlossen/);
    await expect(buchen("2025-09-30")).rejects.toThrow(/2025.*abgeschlossen/);
    await buchen("2025-10-01");
    expect(await sql`select id from allocations`).toHaveLength(1);
  });

  it("zählt eine extern vermerkte Jahres-USt, aber weder eine EÜR noch eine fehlgeschlagene Übermittlung", async () => {
    await sql`insert into annual_submissions (year, form, kind, ok, code, message, figures, request_xml, response_xml, server_response_xml)
      values (2025, 'ust', 'vermerk', true, 0, 'Extern abgegeben', '{"amount":12345}', '', '', ''),
             (2024, 'euer', 'send', true, 0, '', '{}', '', '', ''),
             (2023, 'ust', 'send', false, 1, 'Fehler', '{}', '', '', '')`;
    expect(await bank.gemeldeteUstJahre()).toEqual([2025]);
  });

  it("weist auf abgegebene Voranmeldungen und Jahreserklärungen hin, ohne sie zu verändern", async () => {
    await sql`insert into vat_returns (year, month, status, source, sent_at, locked_at) values (2025, 44, 'sent', 'manuell', now(), now())`;
    await sql`insert into annual_submissions (year, form, kind, ok, code, message, figures, request_xml, response_xml, server_response_xml)
      values (2025, 'ust', 'send', true, 0, '', '{}', '', '', ''), (2026, 'ust', 'test', true, 0, '', '{}', '', '', '')`;
    expect(await bank.gemeldeteVoranmeldungen()).toContain("2025-12");
    expect(await bank.gemeldeteUstJahre()).toEqual([2025]);
    await bank.allocate(actor, { transactionId: await umsatz(), ...teil(250_00, true) });
    expect(await sql`select status from vat_returns`).toMatchObject([{ status: "sent" }]);
    expect(await sql`select figures from annual_submissions where year = 2025`).toMatchObject([{ figures: {} }]);
  });

  it("hängt nur PDFs an den steuerfreien Teil und erhält sie bei Aufhebung im Jahresarchiv", async () => {
    const transactionId = await umsatz();
    await bank.allocateSplit(actor, { transactionId, parts: [teil(150_00, true), { kind: "privat", amount: 100_00 }] });
    const zuordnungen = async () => (await bank.transactionDetail(transactionId))!.allocations;
    const [direkt, privat] = await zuordnungen();
    const id = direkt!.id;
    const file = { filename: "../Abrechnung.pdf", bytes: new TextEncoder().encode("%PDF-1.4\nAbrechnung\n%%EOF") };
    await expect(bank.addAllocationFile(actor, privat!.id, file)).rejects.toThrow(/steuerfrei/);
    await expect(bank.addAllocationFile(actor, id, { ...file, bytes: new Uint8Array([0]) })).rejects.toThrow(/PDF/);
    await bank.addAllocationFile(actor, id, file);
    await expect(bank.addAllocationFile(actor, id, file)).rejects.toThrow(/bereits/);
    const [mitBeleg, ohneBeleg] = await zuordnungen();
    expect(mitBeleg!.files).toMatchObject([{ filename: "Abrechnung.pdf" }]);
    expect(ohneBeleg!.files).toEqual([]);
    const fileId = mitBeleg!.files[0]!.id;
    expect(await bank.allocationFile(fileId)).toMatchObject({ filename: "Abrechnung.pdf" });
    expect(await sql`select actor from audit_log where table_name = 'allocation_files' and row_id = ${fileId}`).toMatchObject([{ actor }]);
    await expect(sql`delete from allocation_files where id = ${fileId}`).rejects.toThrow();
    await bank.reverseAllocation(actor, id, "2026-02-01");
    await expect(bank.addAllocationFile(actor, id, file)).rejects.toThrow(/aufgehoben/);
    expect((await zuordnungen())[0]!.files).toEqual(mitBeleg!.files);
    const { bankFiles } = await import("../archiv/export-bank.ts");
    const probleme: string[] = [];
    const archiv = [];
    for await (const datei of bankFiles(2026, new Map(), new Map(), probleme)) archiv.push(datei);
    expect(probleme).toEqual([]);
    expect(archiv.find((f) => f.path === `bank/belege/${id}/Abrechnung.pdf`)?.content).toEqual(file.bytes);
  });
});

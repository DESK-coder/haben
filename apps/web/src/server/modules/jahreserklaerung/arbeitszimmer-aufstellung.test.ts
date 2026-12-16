import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * Die Jahresaufstellung des Arbeitszimmers aus Journal und Belegen (#2934), gegen Postgres. Fläche und Bezeichnung kommen
 * aus den Positionen des Belegs, je Fläche entsteht ein Abschnitt von der ersten bis zur letzten Buchung (#3000), das PDF
 * entsteht, und die Differenz zu einem noch offenen Beleg steht als Hinweis auf dem Blatt statt still zu bleiben. Der
 * gemischte Fall — Pauschale und Belege im selben Jahr — ist gesperrt (`arbeitszimmerIssues`) und wird hier nicht gebucht.
 */

function pdfText(pdf: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), "haben-az-jahr-"));
  try {
    writeFileSync(join(dir, "aufstellung.pdf"), pdf);
    return execFileSync("pdftotext", ["-layout", join(dir, "aufstellung.pdf"), "-"], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!testDatabaseUrl)("Jahresaufstellung Arbeitszimmer (Postgres)", () => {
  let documents: typeof import("../belege/documents.ts");
  let cancellation: typeof import("../belege/cancellation.ts");
  let pauschalen: typeof import("../buchhaltung/pauschalen.ts");
  let annual: typeof import("./annual.ts");
  let aufstellung: typeof import("./arbeitszimmer-aufstellung.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  const TODAY = "2026-01-15";
  let fileSeq = 0;

  beforeAll(async () => {
    sql = await setupTestDb();
    documents = await import("../belege/documents.ts");
    cancellation = await import("../belege/cancellation.ts");
    pauschalen = await import("../buchhaltung/pauschalen.ts");
    annual = await import("./annual.ts");
    aufstellung = await import("./arbeitszimmer-aufstellung.ts");
  }, 30_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    // Der Dateiname des Belegs zählt mit, damit die Belegnummer im Test vorhersagbar bleibt
    fileSeq = 0;
    await leeren(sql)`truncate document_cancellations, vat_returns, allocations, bank_transactions, bank_imports, bank_accounts, cash_entries,
      journal_lines, journal_entries, document_splits, document_amounts, documents, pauschalen, year_closings, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, versteuerung, kontenrahmen, kleinunternehmer, rechtsform)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY', 'ist', 'SKR03', false, 'einzelunternehmen')`;
  });

  const flaeche = { kind: "area", business: 16_000, total: 48_000 } as const;

  /** Betrieblicher Anteil in Hundertsteln Prozent, aufgerundet wie `flaechenSatz`: 16.000 von 48.000 sind 3.334 */
  const betrieblichProzent = (a: { business: number; total: number }) => Math.ceil((a.business * 10_000) / a.total);

  /**
   * Ein Beleg mit einer Arbeitszimmer-Position und der Entnahme darunter, 33,34 % betrieblich. Die Fläche ist wählbar,
   * der Privatanteil folgt dann ihrem Satz — `flaecheIssues` prüft ihn centgenau.
   */
  async function arbeitszimmerBeleg(
    datum: string,
    betrieblich: number,
    payment: "privat" | "bank",
    beschreibung = "Miete Arbeitszimmer",
    flaecheWahl: { kind: "area"; business: number; total: number } = flaeche,
  ) {
    fileSeq++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x53, fileSeq % 256, Math.floor(fileSeq / 256), 61]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `arbeitszimmer-${fileSeq}.jpg` });
    const steuer = Math.round((betrieblich * 19) / 100);
    const prozent = betrieblichProzent(flaecheWahl);
    const ganz = betrieblich + Math.round((betrieblich * (10_000 - prozent)) / prozent);
    await documents.updateDocument(actor, id, {
      supplierName: "Hausverwaltung Muster",
      supplierUstId: "",
      invoiceNumber: `AZ-${fileSeq}`,
      documentDate: datum,
      dueDate: null,
      category: null,
      payment,
      note: "",
      privateShare: 0,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      amounts: [{ taxRate: 1900, net: ganz, tax: Math.round((ganz * 19) / 100) }],
      positions: [
        { category: "arbeitszimmer", ownAccountId: null, taxRate: 1900, net: betrieblich, description: beschreibung, parentId: null },
        {
          category: "privatentnahme",
          ownAccountId: null,
          taxRate: 1900,
          net: ganz - betrieblich,
          tax: Math.round((ganz * 19) / 100) - steuer,
          description: "",
          parentId: 1,
          allocation: flaecheWahl,
        },
      ],
    } as Parameters<typeof documents.updateDocument>[2]);
    await documents.bookDocument(actor, id);
    return id;
  }

  it("führt je Fläche des Belegs einen Abschnitt, mit erstem und letztem Monat (Umzug)", async () => {
    // Bis Juni das Zimmer mit 16 von 48 qm, ab Juli eines mit 24 von 48 qm: ein Umzug, zwei Flächen, zwei Abschnitte
    await arbeitszimmerBeleg("2025-02-10", 33_340, "privat", "Miete bis Juni");
    await arbeitszimmerBeleg("2025-06-10", 33_340, "privat", "Miete bis Juni");
    await arbeitszimmerBeleg("2025-07-10", 33_340, "privat", "Miete ab Juli", { kind: "area", business: 24_000, total: 48_000 });
    await arbeitszimmerBeleg("2025-12-10", 33_340, "privat", "Miete ab Juli", { kind: "area", business: 24_000, total: 48_000 });
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    expect(a.zeitraeume.map((z) => z.titel)).toEqual(["Februar bis Juni · 16,00 von 48,00 qm", "Juli bis Dezember · 24,00 von 48,00 qm"]);
    expect(a.zeitraeume.map((z) => z.zeilen.length)).toEqual([2, 2]);
    expect(a.zeitraeume.map((z) => z.summeBetrieblich)).toEqual([66_680, 66_680]);
    // Die Fläche steht an der Zeile, der Abschnitt ist keine zweite Wahrheit darüber
    expect(a.zeitraeume[1]!.zeilen[0]!.flaeche).toEqual({ arbeitszimmer: 24, wohnung: 48, prozent: 5_000 });
    // Keine Pauschale gebucht, also kein Pauschalenblock
    expect(a.pauschale).toBeNull();
    expect(a.hinweise.filter((h) => h.startsWith("Abgleich mit der Anlage EÜR"))).toEqual([]);
  });

  it("nimmt Fläche, Bezeichnung und den privaten Anteil aus den Positionen des Belegs", async () => {
    await arbeitszimmerBeleg("2025-02-10", 33_340, "privat");
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    const zeile = a.zeitraeume[0]!.zeilen[0]!;
    expect(zeile.flaeche).toEqual({ arbeitszimmer: 16, wohnung: 48, prozent: 3_334 });
    expect(zeile.bezeichnung).toBe("Miete Arbeitszimmer");
    expect(zeile.beleg).toBe("AZ-1");
    expect(zeile.konto).toBe("4288");
    expect(zeile.zeile).toBe("E6003101");
    expect(zeile.betrieblich).toBe(33_340);
    // Die Entnahme bucht das Journal brutto (1800/2100): 666,60 netto plus 126,65 USt
    expect(zeile.privat).toBe(79_325);
    expect(a.zeitraeume[0]!.summePrivat).toBe(79_325);
  });

  /**
   * Ein Beleg mit Arbeitszimmer-Position und ihrer „davon privat“-Entnahme ohne Fläche (`allocation` null), wie das
   * Formular sie speichert, wenn der Anteil als Prozent oder Betrag eingegeben ist; `privat` null heißt: keine Entnahme.
   */
  async function arbeitszimmerBelegOhneFlaeche(datum: string, betrieblich: number, privat: number | null) {
    fileSeq++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x53, fileSeq % 256, Math.floor(fileSeq / 256), 61]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `arbeitszimmer-ohne-flaeche-${fileSeq}.jpg` });
    const steuer = (net: number) => Math.round((net * 19) / 100);
    const positions = [
      { category: "arbeitszimmer" as const, ownAccountId: null, taxRate: 1900, net: betrieblich, description: "Miete Arbeitszimmer", parentId: null },
      ...(privat === null
        ? []
        : [{ category: "privatentnahme" as const, ownAccountId: null, taxRate: 1900, net: privat, tax: steuer(privat), description: "", parentId: 1 }]),
    ];
    const netto = betrieblich + (privat ?? 0);
    await documents.updateDocument(actor, id, {
      supplierName: "Hausverwaltung Muster",
      supplierUstId: "",
      invoiceNumber: `AZ-${fileSeq}`,
      documentDate: datum,
      dueDate: null,
      category: null,
      payment: "privat",
      note: "",
      privateShare: 0,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      amounts: [{ taxRate: 1900, net: netto, tax: steuer(netto) }],
      positions,
    } as Parameters<typeof documents.updateDocument>[2]);
    await documents.bookDocument(actor, id);
    return id;
  }

  /** Ein Beleg mit zwei Arbeitszimmer-Positionen in verschiedenen Räumen (16 von 48 und 8 von 48 qm), je mit Entnahme */
  async function arbeitszimmerBelegZweiRaeume(datum: string) {
    fileSeq++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x53, fileSeq % 256, Math.floor(fileSeq / 256), 61]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `arbeitszimmer-zwei-${fileSeq}.jpg` });
    const entnahme = (net: number, parentId: number, business: number) => ({
      category: "privatentnahme" as const,
      ownAccountId: null,
      taxRate: 1900,
      net,
      tax: Math.round((net * 19) / 100),
      description: "",
      parentId,
      allocation: { kind: "area" as const, business, total: 48_000 },
    });
    await documents.updateDocument(actor, id, {
      supplierName: "Hausverwaltung Muster",
      supplierUstId: "",
      invoiceNumber: `AZ-${fileSeq}`,
      documentDate: datum,
      dueDate: null,
      category: null,
      payment: "privat",
      note: "",
      privateShare: 0,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      amounts: [{ taxRate: 1900, net: 1_200, tax: 228 }],
      positions: [
        { category: "arbeitszimmer", ownAccountId: null, taxRate: 1900, net: 200, description: "Raum eins", parentId: null },
        entnahme(400, 1, 16_000),
        { category: "arbeitszimmer", ownAccountId: null, taxRate: 1900, net: 100, description: "Raum zwei", parentId: null },
        entnahme(500, 3, 8_000),
      ],
    } as Parameters<typeof documents.updateDocument>[2]);
    await documents.bookDocument(actor, id);
    return id;
  }

  /**
   * Ein Beleg mit zwei Arbeitszimmer-Positionen zu verschiedenen Steuersätzen (19 % und 7 %), je mit ihrer Entnahme und
   * derselben Fläche: Das Journal bucht ihn in zwei Aufwandszeilen, eine je Satz.
   */
  async function arbeitszimmerBelegZweiSaetze(datum: string) {
    fileSeq++;
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x53, fileSeq % 256, Math.floor(fileSeq / 256), 61]);
    const { id } = await documents.uploadDocument(actor, { bytes, filename: `arbeitszimmer-saetze-${fileSeq}.jpg` });
    const steuer = (net: number, rate: number) => Math.round((net * rate) / 10_000);
    // Der Privatanteil folgt der Fläche (33,34 % betrieblich): Entnahme und Steuer je Satz
    const satz = (rate: number, netto: number) => {
      const privat = Math.round((netto * 66_660) / 33_340);
      return {
        position: { category: "arbeitszimmer" as const, ownAccountId: null, taxRate: rate, net: netto, description: `Aufwand ${rate}`, parentId: null },
        entnahme: {
          category: "privatentnahme" as const,
          ownAccountId: null,
          taxRate: rate,
          net: privat,
          tax: steuer(privat, rate),
          description: "",
          parentId: 0,
          allocation: flaeche,
        },
        net: netto + privat,
        tax: steuer(netto, rate) + steuer(privat, rate),
      };
    };
    const neunzehn = satz(1900, 20_000);
    const sieben = satz(700, 10_000);
    await documents.updateDocument(actor, id, {
      supplierName: "Hausverwaltung Muster",
      supplierUstId: "",
      invoiceNumber: `AZ-${fileSeq}`,
      documentDate: datum,
      dueDate: null,
      category: null,
      payment: "privat",
      note: "",
      privateShare: 0,
      reverseCharge: null,
      currency: "EUR",
      exchangeRate: null,
      amounts: [
        { taxRate: 1900, net: neunzehn.net, tax: neunzehn.tax },
        { taxRate: 700, net: sieben.net, tax: sieben.tax },
      ],
      positions: [neunzehn.position, { ...neunzehn.entnahme, parentId: 1 }, sieben.position, { ...sieben.entnahme, parentId: 3 }],
    } as Parameters<typeof documents.updateDocument>[2]);
    await documents.bookDocument(actor, id);
    return id;
  }

  it("zählt eine Privatentnahme ohne Fläche mit ihrem gebuchten Betrag in privat und Summe privat", async () => {
    // Eine „davon privat“-Entnahme ohne Fläche (allocation null) trägt ihren Betrag in privat; die Fläche bleibt leer,
    // weil keine da ist. Ein Beleg ohne „davon privat“ bleibt bei 0, und die Summe privat summiert beide Zeilen.
    await arbeitszimmerBelegOhneFlaeche("2025-02-10", 20_000, 40_000);
    await arbeitszimmerBelegOhneFlaeche("2025-03-10", 10_000, null);
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    const block = a.zeitraeume[0]!;
    expect(block.titel).toBe("Jahr");
    const mitEntnahme = block.zeilen.find((z) => z.beleg === "AZ-1")!;
    const ohneEntnahme = block.zeilen.find((z) => z.beleg === "AZ-2")!;
    // Die Entnahme bucht das Journal brutto: 400,00 netto plus 76,00 USt
    expect(mitEntnahme).toMatchObject({ betrieblich: 20_000, privat: 47_600, flaeche: null });
    expect(ohneEntnahme).toMatchObject({ betrieblich: 10_000, privat: 0, flaeche: null });
    expect(block.summePrivat).toBe(47_600);
  });

  it("führt einen Beleg mit zwei Räumen auf eine Zeile ohne Fläche zusammen", async () => {
    await arbeitszimmerBelegZweiRaeume("2025-02-10");
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    // Ein Beleg ist eine Zeile: Zwei Räume mit verschiedenen Flächen lassen sich nicht auf eine Fläche zurückführen, und
    // eine Fläche je Beleg ist die Zusage des ADR; die Zeile bleibt deshalb ohne Fläche statt eine zu raten
    expect(a.zeitraeume[0]!.zeilen).toHaveLength(1);
    // Die Entnahmen buchen brutto: 400,00 + 76,00 USt und 500,00 + 95,00 USt
    expect(a.zeitraeume[0]!.zeilen[0]).toMatchObject({ netto: 300, steuer: 57, betrieblich: 300, privat: 1_071, flaeche: null });
  });

  it("setzt Netto, Steuer und Privatanteil je Buchungszeile, nicht je Beleg", async () => {
    await arbeitszimmerBelegZweiSaetze("2025-02-10");
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    const block = a.zeitraeume[0]!;
    // Zwei Steuersätze, zwei Aufwandszeilen: Netto, Steuer und die Entnahme gehören zum Satz der Zeile. Vorher stand an
    // jeder Zeile der ganze Beleg, der Privatanteil zählte also doppelt
    expect(block.zeilen).toHaveLength(2);
    expect(block.zeilen.map((z) => [z.netto, z.steuer, z.betrieblich, z.privat]).sort((x, y) => x[0]! - y[0]!)).toEqual([
      [10_000, 700, 10_000, 21_394],
      [20_000, 3_800, 20_000, 47_586],
    ]);
    expect(block.summeBetrieblich).toBe(30_000);
    // 599,82 EUR privat netto plus 89,98 EUR USt auf dem Beleg, nicht 1.379,60 EUR
    expect(block.summePrivat).toBe(68_980);
    expect(block.zeilen[0]!.flaeche).toEqual({ arbeitszimmer: 16, wohnung: 48, prozent: 3_334 });
  });

  it("gibt der Stornozeile ihr Vorzeichen auch in Netto und Steuer mit", async () => {
    const storniert = await arbeitszimmerBeleg("2025-02-10", 25_000, "privat");
    await cancellation.cancelDocument(actor, storniert, { reason: "Doppelt erfasst" }, TODAY);
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    const zeilen = a.zeitraeume[0]!.zeilen;
    expect(zeilen).toHaveLength(2);
    // Die Stornozeile ist eine Buchung mit getauschten Seiten: Ihr Vorzeichen gilt für alle Beträge der Zeile, nicht nur
    // für den betrieblichen Anteil
    const storno = zeilen.find((z) => z.betrieblich < 0)!;
    expect(storno.netto).toBe(-25_000);
    expect(storno.steuer).toBe(-4_750);
    expect(storno.privat).toBeLessThan(0);
    // Zusammen mit der Ausgangsbuchung steht die Zeile auf null, auch in der Summe des Zeitraums
    expect(zeilen.reduce((summe, z) => summe + z.netto, 0)).toBe(0);
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(0);
    expect(a.zeitraeume[0]!.summePrivat).toBe(0);
    expect(a.hinweise.filter((h) => h.startsWith("Abgleich mit der Anlage EÜR"))).toEqual([]);
  });

  it("lässt die gebuchte Pauschale nicht als Aufwand durchgehen", async () => {
    await pauschalen.createPauschale(actor, { art: "arbeitszimmer", jahr: 2025, monate: [1, 2, 3, 4, 5, 6] }, TODAY);
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    // Die Pauschale steht im Journal auf demselben Konto (4288); als Kostenzeile darf sie nicht auftauchen
    expect(a.zeitraeume[0]!.zeilen).toEqual([]);
    // Und ihre Monate erzeugen keinen Kostenabschnitt: genau ein Abschnitt „Jahr“, kein „Januar bis Juni“ (#3000)
    expect(a.zeitraeume.map((z) => z.titel)).toEqual(["Jahr"]);
    expect(a.pauschale).toMatchObject({ betrag: 63_000, monate: [1, 2, 3, 4, 5, 6] });
    expect(a.hinweise.join(" ")).toContain("keine Aufwendungen");
  });

  it("erzeugt das PDF mit den Summen im Text, und ein Jahr ohne Daten hat keines", async () => {
    // Nur Belege: eine Pauschale im selben Jahr sperrt die Übermittlung (`arbeitszimmerIssues`) und kommt hier nicht vor
    await arbeitszimmerBeleg("2025-02-10", 33_340, "privat");
    const datei = (await aufstellung.arbeitszimmerAufstellungDatei(2025, "2025-12-31"))!;
    expect(datei.filename).toBe("Jahresaufstellung-Arbeitszimmer-2025.pdf");
    expect(new TextDecoder().decode(datei.pdf.slice(0, 5))).toBe("%PDF-");
    const text = pdfText(datei.pdf);
    expect(text).toContain("Jahresaufstellung häusliches Arbeitszimmer 2025");
    expect(text).toContain("Zeitraum Februar · 16,00 von 48,00 qm");
    // N4 (#3000): Der Satz zur fehlenden Handeingabe steht auf dem Blatt, nicht nur im Code. Im extrahierten Text
    // bricht die Zeile um, deshalb über den um Leerraum zusammengefassten Blatt-Text prüfen.
    expect(text.replace(/\s+/g, " ")).toContain("führt dieses Blatt bei tatsächlichen Kosten nicht");
    expect(text).toContain("333,40");
    expect(text).toContain("16,00 von 48,00 qm");
    expect(text).toContain("33,34 %");
    // Kein Blatt ohne Daten: Das Tor ist die Datenlage, nicht die Rechtsform
    expect(await aufstellung.arbeitszimmerAufstellungDatei(2024, "2025-12-31")).toBeNull();
    expect(await aufstellung.arbeitszimmerAufstellungJahr(2024)).toBeNull();
    expect(await aufstellung.arbeitszimmerAufstellungVorhanden(2024)).toBe(false);
  });

  it("nimmt eine Buchung am 31.12. ins Jahr und eine am 01.01. des Folgejahres nicht", async () => {
    // Die obere Jahresgrenze ist der 31.12. einschließlich: Silvester gehört noch in dieses Jahr, Neujahr schon ins nächste
    await arbeitszimmerBeleg("2025-12-31", 33_340, "privat", "Miete Silvester");
    await arbeitszimmerBeleg("2026-01-01", 12_500, "privat", "Miete Neujahr");
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    expect(a.zeitraeume[0]!.zeilen).toHaveLength(1);
    expect(a.zeitraeume[0]!.zeilen[0]).toMatchObject({ beleg: "AZ-1", datum: "2025-12-31", betrieblich: 33_340 });
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(33_340);
    const b = (await aufstellung.arbeitszimmerAufstellungJahr(2026))!;
    expect(b.zeitraeume[0]!.zeilen).toHaveLength(1);
    expect(b.zeitraeume[0]!.zeilen[0]).toMatchObject({ beleg: "AZ-2", datum: "2026-01-01", betrieblich: 12_500 });
  });

  it("nennt die Differenz zur Anlage EÜR, wenn ein Beleg erst mit der Zahlung zählt", async () => {
    // payment „bank“ ohne Bankzuordnung: gebucht auf Verbindlichkeiten, in der EÜR erst mit der Zahlung (§ 11 EStG)
    await arbeitszimmerBeleg("2025-02-10", 33_340, "bank");
    const euer = await annual.euerYear(2025);
    expect(euer.figures.arbeitszimmer ?? 0).toBe(0);
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    expect(a.zeitraeume[0]!.summeBetrieblich).toBe(33_340);
    const hinweis = a.hinweise.find((h) => h.startsWith("Abgleich mit der Anlage EÜR"));
    expect(hinweis).toContain("333,40\u00a0€");
    expect(hinweis).toContain("0,00\u00a0€");
    // Das Tor des Abrufs ist die Datenlage und nicht die EÜR-Zahl: der Link erscheint, obwohl dort 0 steht, und das
    // Blatt trägt den Betrag schon vor der Zahlung
    expect(await aufstellung.arbeitszimmerAufstellungVorhanden(2025)).toBe(true);
    const datei = (await aufstellung.arbeitszimmerAufstellungDatei(2025, "2025-12-31"))!;
    expect(pdfText(datei.pdf)).toContain("333,40");
  });

  it("setzt in den Abgleich-Hinweis den Tausenderpunkt", async () => {
    // 1.333,40 € stehen als 1.333,40 im Text, nicht als 1333,40
    await arbeitszimmerBeleg("2025-02-10", 133_340, "bank");
    const a = (await aufstellung.arbeitszimmerAufstellungJahr(2025))!;
    const hinweis = a.hinweise.find((h) => h.startsWith("Abgleich mit der Anlage EÜR"));
    expect(hinweis).toContain("1.333,40\u00a0€");
    expect(hinweis).toContain("0,00\u00a0€");
  });
});

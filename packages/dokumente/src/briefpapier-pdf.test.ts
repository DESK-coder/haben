import { deflateSync } from "node:zlib";
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFString, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { sampleDocument } from "./samples.ts";
import { briefpapierUnterlegen, pruefeBriefpapierPdf } from "./briefpapier-pdf.ts";
import { parseContent } from "./briefpapier-pdf-inhalt.ts";
import { renderInvoicePdf } from "./pdf.ts";

describe("PDF-Briefpapier", () => {
  it("akzeptiert ein PDF/A-Briefpapier aus Typst", async () => {
    expect(await pruefeBriefpapierPdf(renderInvoicePdf(sampleDocument()))).toEqual({ geeignet: true, gruende: [] });
  });

  it("lehnt nicht eingebettete Schriften ab", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage().drawText("Nicht eingebettet", { font: await pdf.embedFont(StandardFonts.Helvetica) });
    expect((await pruefeBriefpapierPdf(await pdf.save())).gruende.join(" ")).toContain("Schrift ist nicht in das PDF eingebettet");
  });

  it("akzeptiert selbst eingebettete Type-3-Schriften ohne FontDescriptor", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const charProc = pdf.context.register(pdf.context.stream(new TextEncoder().encode("600 0 d0 0 0 600 700 re f")));
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { A: charProc },
        Encoding: { Type: "Encoding", Differences: [65, "A"] },
        FirstChar: 65,
        LastChar: 65,
        Widths: [600],
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3 12 Tf 100 700 Td (A) Tj ET"))));

    expect(await pruefeBriefpapierPdf(await pdf.save())).toEqual({ geeignet: true, gruende: [] });
  });

  it("lehnt Type-3-Schriften ohne CharProcs ab", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        Encoding: { Type: "Encoding", Differences: [65, "A"] },
        FirstChar: 65,
        LastChar: 65,
        Widths: [600],
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3MissingCharProcs"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3MissingCharProcs 12 Tf 100 700 Td (A) Tj ET"))));

    expect((await pruefeBriefpapierPdf(await pdf.save())).geeignet).toBe(false);
  });

  it("lehnt verwendete Type-3-Glyphen ohne CharProc-Stream ab", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: {},
        Encoding: { Type: "Encoding", Differences: [65, "A"] },
        FirstChar: 65,
        LastChar: 65,
        Widths: [600],
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3MissingGlyph"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3MissingGlyph 12 Tf 100 700 Td (A) Tj ET"))));

    expect((await pruefeBriefpapierPdf(await pdf.save())).geeignet).toBe(false);
  });

  it("behält die Type-3-Schrift über Inhaltsstreams hinweg", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: {},
        Encoding: { Type: "Encoding", Differences: [65, "A"] },
        FirstChar: 65,
        LastChar: 65,
        Widths: [600],
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3Split"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3Split 12 Tf 100 700 Td"))));
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("(A) Tj ET"))));

    expect((await pruefeBriefpapierPdf(await pdf.save())).geeignet).toBe(false);
  });

  it("akzeptiert WinAnsi-Type-3-Glyphen außerhalb des ASCII-Bereichs", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const charProc = pdf.context.register(pdf.context.stream(new TextEncoder().encode("600 0 d0 0 0 600 700 re f")));
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { eacute: charProc },
        Encoding: "WinAnsiEncoding",
        FirstChar: 233,
        LastChar: 233,
        Widths: [600],
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3WinAnsi"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3WinAnsi 12 Tf 100 700 Td (\\351) Tj ET"))));

    expect(await pruefeBriefpapierPdf(await pdf.save())).toEqual({ geeignet: true, gruende: [] });
  });

  it("akzeptiert StandardEncoding-Type-3-Glyphen außerhalb des ASCII-Bereichs", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const charProc = pdf.context.register(pdf.context.stream(new TextEncoder().encode("600 0 d0 0 0 600 700 re f")));
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { A: charProc, exclamdown: charProc },
        // PDF Reference 1.7 §§5.5.5, 5.7.1: ohne BaseEncoding gilt für nonsymbolische Fonts StandardEncoding.
        FontDescriptor: pdf.context.register(pdf.context.obj({ Type: "FontDescriptor", FontName: "Fixture", Flags: 32, ItalicAngle: 0 })),
        Encoding: { Type: "Encoding", Differences: [65, "A"] },
        FirstChar: 161,
        LastChar: 161,
        Widths: [600],
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3StandardEncoding"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3StandardEncoding 12 Tf <A1> Tj ET"))));

    expect(await pruefeBriefpapierPdf(await pdf.save())).toEqual({ geeignet: true, gruende: [] });
  });

  it("lehnt StandardEncoding als benannte Type-3-Kodierung ab", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const charProc = pdf.context.register(pdf.context.stream(new TextEncoder().encode("600 0 d0 0 0 600 700 re f")));
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { exclamdown: charProc },
        Encoding: "StandardEncoding",
        FirstChar: 161,
        LastChar: 161,
        Widths: [600],
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3InvalidStandardEncoding"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(
      pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3InvalidStandardEncoding 12 Tf 100 700 Td <A1> Tj ET"))),
    );

    expect((await pruefeBriefpapierPdf(await pdf.save())).geeignet).toBe(false);
  });

  it("begrenzt die Anzahl von Inhaltsoperanden", () => {
    expect(parseContent("() ".repeat(1_001), () => false).ungueltig).toBe(true);
  });

  it("begrenzt auch die Textoperanden innerhalb eines TJ-Arrays", () => {
    expect(parseContent(`[${"()".repeat(1_001)}] TJ`, () => false).ungueltig).toBe(true);
  });

  it("akzeptiert MacRoman-Type-3-Glyphen außerhalb des ASCII-Bereichs", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const charProc = pdf.context.register(pdf.context.stream(new TextEncoder().encode("600 0 d0 0 0 600 700 re f")));
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { eacute: charProc },
        Encoding: "MacRomanEncoding",
        FirstChar: 142,
        LastChar: 142,
        Widths: [600],
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3MacRoman"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3MacRoman 12 Tf 100 700 Td (\\216) Tj ET"))));

    expect(await pruefeBriefpapierPdf(await pdf.save())).toEqual({ geeignet: true, gruende: [] });
  });

  it("akzeptiert MacExpert-Type-3-Glyphen außerhalb des ASCII-Bereichs", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const charProc = pdf.context.register(pdf.context.stream(new TextEncoder().encode("600 0 d0 0 0 600 700 re f")));
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { AEsmall: charProc },
        Encoding: "MacExpertEncoding",
        FirstChar: 190,
        LastChar: 190,
        Widths: [600],
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3MacExpert"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3MacExpert 12 Tf 100 700 Td (\\276) Tj ET"))));

    expect(await pruefeBriefpapierPdf(await pdf.save())).toEqual({ geeignet: true, gruende: [] });
  });

  it("erkennt fehlende MacExpert-Glyphen aus der Appendix-Tabelle", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const charProc = pdf.context.register(pdf.context.stream(new TextEncoder().encode("600 0 d0 0 0 600 700 re f")));
    const font = pdf.context.register(
      pdf.context.obj({
        Type: "Font",
        Subtype: "Type3",
        FontBBox: [0, 0, 600, 700],
        FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: { comma: charProc, colon: charProc, onequarter: charProc, nsuperior: charProc },
        Encoding: "MacExpertEncoding",
        FirstChar: 44,
        LastChar: 246,
        Widths: Array.from({ length: 203 }, () => 600),
        Resources: {},
      }),
    );
    const resources = page.node.Resources()!;
    const fonts = resources.lookupMaybe(PDFName.of("Font"), PDFDict) ?? pdf.context.obj({});
    fonts.set(PDFName.of("Type3MacExpertLuecken"), font);
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(
      pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /Type3MacExpertLuecken 12 Tf 100 700 Td <2C3A47F6> Tj ET"))),
    );

    expect(await pruefeBriefpapierPdf(await pdf.save())).toEqual({ geeignet: true, gruende: [] });
  });

  it("lehnt Textoperatoren mit fehlender Font-Ressource ab", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /MissingFont 12 Tf (A) Tj ET"))));

    expect((await pruefeBriefpapierPdf(await pdf.save())).geeignet).toBe(false);
  });

  it("stellt die Type-3-Schrift mit dem Grafikzustand q/Q wieder her", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const encoding = { Type: "Encoding", Differences: [66, "B"] };
    const makeFont = (charProcs: Record<string, PDFRef>) =>
      pdf.context.register(
        pdf.context.obj({
          Type: "Font",
          Subtype: "Type3",
          FontBBox: [0, 0, 600, 700],
          FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: charProcs,
          Encoding: encoding,
          FirstChar: 66,
          LastChar: 66,
          Widths: [600],
          Resources: {},
        }),
      );
    const charProc = pdf.context.register(pdf.context.stream(new TextEncoder().encode("600 0 d0 0 0 600 700 re f")));
    const fonts = pdf.context.obj({ MissingB: makeFont({}), HasB: makeFont({ B: charProc }) });
    const resources = page.node.Resources()!;
    resources.set(PDFName.of("Font"), fonts);
    page.node.addContentStream(
      pdf.context.register(pdf.context.stream(new TextEncoder().encode("BT /MissingB 12 Tf ET q BT /HasB 12 Tf ET Q BT 100 700 Td (B) Tj ET"))),
    );

    expect((await pruefeBriefpapierPdf(await pdf.save())).geeignet).toBe(false);
  });

  it("lehnt nicht eingebettete Schriften in Form-XObjects ab", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const form = pdf.context.stream(new TextEncoder().encode("BT /F1 12 Tf (Nicht eingebettet) Tj ET"), {
      Type: PDFName.of("XObject"),
      Subtype: PDFName.of("Form"),
      FormType: pdf.context.obj(1),
      BBox: pdf.context.obj([0, 0, 100, 100]),
      Resources: pdf.context.obj({ Font: pdf.context.obj({ F1: font.ref }) }),
    });
    const formRef = pdf.context.register(form);
    const resources = page.node.Resources()!;
    const xobjects = resources.lookupMaybe(PDFName.of("XObject"), PDFDict) ?? pdf.context.obj({});
    xobjects.set(PDFName.of("BriefpapierForm"), formRef);
    resources.set(PDFName.of("XObject"), xobjects);
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("/BriefpapierForm Do"))));

    expect((await pruefeBriefpapierPdf(await pdf.save())).gruende.join(" ")).toContain("Schrift ist nicht in das PDF eingebettet");
  });

  it("lehnt CMYK-Farben ab", async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage();
    page.node.addContentStream(pdf.context.register(pdf.context.stream(new TextEncoder().encode("/DeviceCMYK cs 0 0 0 1 scn"))));
    expect((await pruefeBriefpapierPdf(await pdf.save())).gruende.join(" ")).toContain("CMYK-Farben");
  });

  it("begrenzt die Dekompression eines innerhalb des Uploadlimits komprimierten PDF-Streams", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const entpackt = new Uint8Array(64 * 1024 * 1024).fill(0x20);
    const stream = PDFRawStream.of(pdf.context.obj({ Filter: PDFName.of("FlateDecode") }), deflateSync(entpackt));
    pdf.context.register(stream);
    const bytes = await pdf.save();
    expect(bytes.byteLength).toBeLessThanOrEqual(65_914);

    const result = await pruefeBriefpapierPdf(bytes);
    expect(result.geeignet).toBe(false);
    expect(result.gruende.join(" ")).toContain("Stream-Prüfung");
  });

  it("verarbeitet Inline-Bilder mit Decode-Array statt festzuhängen", async () => {
    const beleg = await PDFDocument.create();
    beleg.addPage();
    const briefpapier = await PDFDocument.create();
    const seite = briefpapier.addPage();
    seite.node.addContentStream(
      briefpapier.context.register(
        briefpapier.context.stream(new TextEncoder().encode("BI /W 1 /H 1 /BPC 8 /CS /RGB /Decode [0 1 0 1 0 1] ID \u0000\u0000\u0000 EI")),
      ),
    );

    await briefpapierUnterlegen(await beleg.save(), await briefpapier.save());
  }, 5_000);

  it("lehnt Formularfelder ab", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    pdf.getForm().createTextField("name");
    expect((await pruefeBriefpapierPdf(await pdf.save())).gruende.join(" ")).toContain("Formularfelder");
  });

  it("lehnt automatische JavaScript-Aktionen ab", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    pdf.catalog.set(PDFName.of("OpenAction"), pdf.context.obj({ S: "JavaScript", JS: "app.alert('x')" }));
    expect((await pruefeBriefpapierPdf(await pdf.save())).gruende.join(" ")).toContain("JavaScript oder eine automatische Aktion");
  });

  it("lehnt JavaScript in der Aktionskette eines druckbaren Links ab", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const annotation = pdf.context.obj({
      Type: "Annot",
      Subtype: "Link",
      Rect: [0, 0, 20, 20],
      F: 4,
      A: { S: "URI", URI: PDFString.of("https://example.org"), Next: { S: "JavaScript", JS: PDFString.of("app.alert(1)") } },
    });
    page.node.addAnnot(pdf.context.register(annotation));

    const result = await pruefeBriefpapierPdf(await pdf.save());
    expect(result.geeignet).toBe(false);
    expect(result.gruende.join(" ")).toContain("JavaScript oder eine automatische Aktion");
    expect(result.gruende.filter((grund) => grund.includes("JavaScript"))).toHaveLength(1);
  });

  it("prüft gültige PDF-Farbraum-Einträge mit einer Softmask /None weiter", async () => {
    const pdf = await PDFDocument.load(renderInvoicePdf(sampleDocument()));
    const page = pdf.getPages()[0]!;
    const resources = page.node.Resources()!;
    const extGState = resources.lookupMaybe(PDFName.of("ExtGState"), PDFDict) ?? pdf.context.obj({});
    extGState.set(PDFName.of("BriefpapierMaske"), pdf.context.obj({ SMask: PDFName.of("None") }));
    resources.set(PDFName.of("ExtGState"), extGState);

    expect(await pruefeBriefpapierPdf(await pdf.save())).toEqual({ geeignet: true, gruende: [] });
  });

  it("legt die PDF-Seite unter den Beleg und übernimmt druckbare Links", async () => {
    const hintergrund = await PDFDocument.create();
    const quellseite = hintergrund.addPage();
    for (const [uri, rect] of [
      ["https://example.org", [20, 20, 150, 40]],
      ["mailto:info@example.org", [20, 50, 180, 70]],
    ] as const) {
      const annot = hintergrund.context.obj({
        Type: "Annot",
        Subtype: "Link",
        Rect: rect,
        Border: [0, 0, 0],
        F: 4,
        A: { S: "URI", URI: PDFString.of(uri) },
      });
      quellseite.node.addAnnot(hintergrund.context.register(annot));
    }
    quellseite.drawText("Briefpapier-Text", { x: 20, y: 30, font: await hintergrund.embedFont(StandardFonts.Helvetica) });

    const result = await briefpapierUnterlegen(renderInvoicePdf(sampleDocument()), await hintergrund.save());
    const pdf = await PDFDocument.load(result);
    const page = pdf.getPages()[0]!;
    const annots = page.node.Annots();
    expect(annots?.size()).toBe(2);
    const copied = (annots?.asArray() ?? []).map((reference) => pdf.context.lookup(reference, PDFDict));
    const uris = copied.map((annotation) => annotation.lookup(PDFName.of("A"), PDFDict).lookup(PDFName.of("URI"), PDFString).decodeText());
    expect(page.node.Contents()).toBeInstanceOf(PDFArray);
    expect(uris).toEqual(["https://example.org", "mailto:info@example.org"]);
    const xobjects = page.node.Resources()!.lookup(PDFName.of("XObject"), PDFDict);
    const briefpapierName = xobjects.entries().find(([, reference]) => {
      const object = pdf.context.lookup(reference);
      return object instanceof PDFRawStream && object.dict.lookup(PDFName.of("Subtype"), PDFName).toString() === "/Form";
    })?.[0];
    expect(briefpapierName).toBeDefined();
    const contents = page.node.Contents();
    if (!(contents instanceof PDFArray)) throw new Error("Die Inhalte liegen nicht in einem PDFArray.");
    expect(Array.from({ length: contents.size() }, (_, index) => contents.get(index)).every((entry) => entry instanceof PDFRef)).toBe(true);
    const streams = Array.from({ length: contents.size() }, (_, index) => {
      const stream = contents.lookupMaybe(index, PDFRawStream);
      return stream ? new TextDecoder().decode(decodePDFRawStream(stream).decode()) : "";
    });
    const briefpapierIndex = streams.findIndex((stream) => stream.includes(`${briefpapierName} Do`));
    const belegIndex = streams.findIndex((stream) => stream.includes("/Artifact <<"));
    expect(briefpapierIndex).toBeGreaterThanOrEqual(0);
    expect(belegIndex).toBeGreaterThan(briefpapierIndex);
    const briefpapierReference = xobjects.get(briefpapierName!);
    if (!briefpapierReference) throw new Error("Das Briefpapier-Form-XObject fehlt.");
    const briefpapierObject = pdf.context.lookup(briefpapierReference);
    expect(briefpapierObject).toBeInstanceOf(PDFRawStream);
    if (!(briefpapierObject instanceof PDFRawStream)) throw new Error("Das Briefpapier liegt nicht als Form-XObject vor.");
    expect(new TextDecoder().decode(decodePDFRawStream(briefpapierObject).decode())).toContain("Tj");
  });

  it("legt Briefpapier bei der Wahl alle auf jede Belegseite", async () => {
    const beleg = await PDFDocument.create();
    const belegFont = await beleg.embedFont(StandardFonts.Helvetica);
    beleg.addPage().drawText("Beleg 1", { font: belegFont });
    beleg.addPage().drawText("Beleg 2", { font: belegFont });
    const hintergrund = await PDFDocument.create();
    hintergrund.addPage().drawText("Briefpapier", { font: await hintergrund.embedFont(StandardFonts.Helvetica) });

    const result = await briefpapierUnterlegen(await beleg.save(), await hintergrund.save(), { backgroundPages: "alle" });
    const pdf = await PDFDocument.load(result);
    expect(pdf.getPages()).toHaveLength(2);
    for (const [index, page] of pdf.getPages().entries()) {
      const xobjects = page.node.Resources()?.lookup(PDFName.of("XObject"), PDFDict);
      const forms = xobjects?.entries().filter(([, reference]) => {
        const object = pdf.context.lookup(reference);
        return object instanceof PDFRawStream && object.dict.lookup(PDFName.of("Subtype"), PDFName).toString() === "/Form";
      });
      expect(forms?.length, `Briefpapier auf Seite ${index + 1}`).toBe(1);
    }
  });
});

import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString } from "pdf-lib";
import type { LetterheadOptions } from "@haben/core";
import { hatUnsichereBriefpapierAktion } from "./briefpapier-pdf-aktionen.ts";

export interface BriefpapierPruefung {
  geeignet: boolean;
  gruende: string[];
}

const name = (value: string) => PDFName.of(value);
const lookupDict = (dict: PDFDict | undefined, key: string): PDFDict | undefined => dict?.lookupMaybe(name(key), PDFDict);
const RESOURCE_OPERATORS: Record<string, string> = {
  Tf: "Font",
  Do: "XObject",
  gs: "ExtGState",
  CS: "ColorSpace",
  cs: "ColorSpace",
  sh: "Shading",
  SCN: "Pattern",
  scn: "Pattern",
  BDC: "Properties",
  DP: "Properties",
};
const CONTENT_OPERATORS = new Set(
  "m l c v y h re S s f F f* B B* b b* n W W* BT ET Tc Tw Tz TL Tf Tr Ts Td TD Tm T* Tj TJ d0 d1 cm q Q w J j M d ri i gs CS cs SC SCN sc scn G g RG rg K k sh BI ID EI Do MP DP BMC BDC EMC BX EX"
    .split(" ")
    .concat(["'", '"']),
);

type PdfNameReplacement = { start: number; end: number; value: string };
const isWhitespace = (char: string | undefined) => char !== undefined && /[\0\t\n\f\r ]/.test(char);
const isDelimiter = (char: string | undefined) => "()<>[]{}/%".includes(char ?? "");

function normalizedName(value: string): string {
  return value.replace(/#([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** Renames only resource-name operands; strings, comments and inline-image bytes remain untouched. */
function renameResourceOperands(content: string, names: Map<string, Map<string, string>>): string {
  const replacements: PdfNameReplacement[] = [];
  const operands: { kind: "name" | "other"; start: number; end: number; value: string }[] = [];
  // let: Der PDF-Inhaltsparser läuft mit einem Cursor monoton durch den Stream.
  let index = 0;

  const skipLiteral = (start: number): number => {
    // let: Klammern in PDF-Textliteralen erfordern eine veränderliche Verschachtelungstiefe.
    let depth = 1;
    // let: Der PDF-Inhaltsparser läuft mit einem Cursor monoton durch den Stream.
    for (let cursor = start + 1; cursor < content.length; cursor++) {
      if (content[cursor] === "\\") cursor++;
      else if (content[cursor] === "(") depth++;
      else if (content[cursor] === ")" && --depth === 0) return cursor + 1;
    }
    return content.length;
  };

  while (index < content.length) {
    if (isWhitespace(content[index])) {
      index++;
      continue;
    }
    if (content[index] === "%") {
      const end = content.indexOf("\n", index);
      index = end < 0 ? content.length : end + 1;
      continue;
    }
    if (content[index] === "(") {
      const end = skipLiteral(index);
      operands.push({ kind: "other", start: index, end, value: "" });
      index = end;
      continue;
    }
    if (content[index] === "<" && content[index + 1] !== "<") {
      const close = content.indexOf(">", index + 1);
      const end = close < 0 ? content.length : close + 1;
      operands.push({ kind: "other", start: index, end, value: "" });
      index = end;
      continue;
    }
    if (content[index] === "/") {
      const start = index++;
      while (index < content.length && !isWhitespace(content[index]) && !isDelimiter(content[index])) index++;
      operands.push({ kind: "name", start, end: index, value: normalizedName(content.slice(start + 1, index)) });
      continue;
    }
    if (isDelimiter(content[index])) {
      operands.push({ kind: "other", start: index, end: index + 1, value: content[index]! });
      index++;
      continue;
    }

    const start = index;
    while (index < content.length && !isWhitespace(content[index]) && !isDelimiter(content[index])) index++;
    const word = content.slice(start, index);
    if (word === "BI") {
      operands.length = 0;
      // let: Der PDF-Inhaltsparser sucht im Inline-Bild-Wörterbuch nach dem ID-Operator.
      let id = index;
      while (id < content.length) {
        while (isWhitespace(content[id])) id++;
        if (content[id] === "/") {
          id++;
          while (id < content.length && !isWhitespace(content[id]) && !isDelimiter(content[id])) id++;
        } else {
          const end = id;
          while (id < content.length && !isWhitespace(content[id]) && !isDelimiter(content[id])) id++;
          if (content.slice(end, id) === "ID") break;
        }
      }
      // let: Der PDF-Inhaltsparser sucht das Ende des Inline-Bildes.
      let end = id + 2;
      while (end < content.length) {
        const found = content.indexOf("EI", end);
        if (found < 0) {
          end = content.length;
          break;
        }
        if (isWhitespace(content[found - 1]) && (isWhitespace(content[found + 2]) || isDelimiter(content[found + 2]))) {
          end = found + 2;
          break;
        }
        end = found + 2;
      }
      index = end;
      continue;
    }

    if (!CONTENT_OPERATORS.has(word)) {
      operands.push({ kind: "other", start, end: index, value: word });
      continue;
    }
    const category = RESOURCE_OPERATORS[word];
    const operand = word === "Tf" ? operands.at(-2) : operands.at(-1);
    if (category && operand?.kind === "name") {
      const replacement = names.get(category)?.get(operand.value);
      if (replacement) replacements.push({ start: operand.start, end: operand.end, value: `/${replacement}` });
    }
    operands.length = 0;
  }

  const rebuilt = replacements.reduce(
    (state, replacement) => ({
      text: state.text + content.slice(state.copied, replacement.start) + replacement.value,
      copied: replacement.end,
    }),
    { text: "", copied: 0 },
  );
  return rebuilt.text + content.slice(rebuilt.copied);
}

function mergeBackgroundResources(target: PDFDict, source: PDFDict, prefix: string): Map<string, Map<string, string>> {
  const renamed = new Map<string, Map<string, string>>();
  for (const category of Object.values(RESOURCE_OPERATORS).filter((value, index, values) => values.indexOf(value) === index)) {
    const sourceValues = lookupDict(source, category);
    if (!sourceValues) continue;
    const targetValues = lookupDict(target, category) ?? target.context.obj({});
    const names = new Map<string, string>();
    for (const [resourceName, value] of sourceValues.entries()) {
      const renamedName = `${prefix}_${category}_${names.size}`;
      names.set(normalizedName(resourceName.toString().slice(1)), renamedName);
      targetValues.set(name(renamedName), value);
    }
    target.set(name(category), targetValues);
    renamed.set(category, names);
  }
  return renamed;
}

function pageContents(document: PDFDocument, page: ReturnType<PDFDocument["addPage"]>): string {
  const contents = page.node.Contents();
  if (!contents) return "";
  const streams =
    contents instanceof PDFArray
      ? Array.from({ length: contents.size() }, (_, index) => document.context.lookup(contents.get(index)))
      : [document.context.lookup(contents)];
  return streams
    .map((stream) => {
      if (!(stream instanceof PDFRawStream)) throw new Error("Der Inhalt des Briefpapiers ist kein PDF-Stream.");
      return new TextDecoder().decode(decodePDFRawStream(stream).decode());
    })
    .join("\n");
}

function ressourcenMitSchrift(resource: PDFDict | PDFRawStream | undefined): PDFDict | undefined {
  if (resource instanceof PDFRawStream) return lookupDict(resource.dict, "Resources");
  if (resource instanceof PDFDict) return lookupDict(resource, "Resources");
  return undefined;
}

/** Prüft Schriften auch in Form-XObjects, Mustern und Type-3-Schriftressourcen. */
function hatNichtEingebetteteSchrift(document: PDFDocument, resources: PDFDict, besucht = new Set<PDFDict>()): boolean {
  if (besucht.has(resources)) return false;
  besucht.add(resources);

  const fonts = lookupDict(resources, "Font");
  for (const [, reference] of fonts?.entries() ?? []) {
    const font = document.context.lookup(reference, PDFDict);
    const descendant = font.lookupMaybe(name("DescendantFonts"), PDFArray)?.lookupMaybe(0, PDFDict);
    const descriptor = lookupDict(font, "FontDescriptor") ?? lookupDict(descendant, "FontDescriptor");
    if (!descriptor || !["FontFile", "FontFile2", "FontFile3"].some((key) => descriptor.has(name(key)))) return true;
    const fontResources = lookupDict(font, "Resources");
    if (fontResources && hatNichtEingebetteteSchrift(document, fontResources, besucht)) return true;
  }

  for (const category of ["XObject", "Pattern"]) {
    const nestedResources = lookupDict(resources, category);
    for (const [, reference] of nestedResources?.entries() ?? []) {
      const object = document.context.lookup(reference);
      const dictionary = object instanceof PDFRawStream ? object.dict : object instanceof PDFDict ? object : undefined;
      const childResources = dictionary ? lookupDict(dictionary, "Resources") : undefined;
      if (childResources && hatNichtEingebetteteSchrift(document, childResources, besucht)) return true;
    }
  }

  const graphicsStates = lookupDict(resources, "ExtGState");
  for (const [, reference] of graphicsStates?.entries() ?? []) {
    const state = document.context.lookup(reference, PDFDict);
    const softMaskRef = state.get(name("SMask"));
    const softMask = softMaskRef ? document.context.lookup(softMaskRef) : undefined;
    if (!(softMask instanceof PDFDict)) continue;
    const groupRef = softMask.get(name("G"));
    if (!groupRef) continue;
    const group = document.context.lookup(groupRef);
    const groupResources = ressourcenMitSchrift(group instanceof PDFRawStream || group instanceof PDFDict ? group : undefined);
    if (groupResources && hatNichtEingebetteteSchrift(document, groupResources, besucht)) return true;
  }
  return false;
}

/** Prüft die Einschränkungen, die ein Briefpapier im PDF/A-3b-Beleg erfüllen muss. */
export async function pruefeBriefpapierPdf(bytes: Uint8Array): Promise<BriefpapierPruefung> {
  try {
    return await pruefeBriefpapierPdfIntern(bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 240) : "Unbekannter Fehler bei der PDF-Prüfung.";
    return { geeignet: false, gruende: [`Die PDF-Prüfung wurde abgebrochen: ${detail}`] };
  }
}

async function pruefeBriefpapierPdfIntern(bytes: Uint8Array): Promise<BriefpapierPruefung> {
  const document = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false }).catch(() => undefined);
  if (!document) {
    return { geeignet: false, gruende: ["Das PDF ist beschädigt oder verschlüsselt."] };
  }

  const gruende = new Set<string>();
  const catalog = document.catalog;
  if (catalog.has(name("AcroForm"))) gruende.add("Das PDF enthält Formularfelder.");

  // Aktionen können in direkt eingebetteten Wörterbüchern liegen, etwa als Next-Aktion eines Links.
  if (hatUnsichereBriefpapierAktion(document)) gruende.add("Das PDF enthält JavaScript oder eine automatische Aktion.");

  const intents = catalog.lookupMaybe(name("OutputIntents"), PDFArray);
  if (!intents || intents.size() === 0) {
    gruende.add("Das PDF legt keinen Ausgabe-Farbraum fest.");
  } else {
    const intent = intents.lookup(0, PDFDict);
    const profileRef = intent.get(name("DestOutputProfile"));
    const profile = profileRef ? document.context.lookup(profileRef) : undefined;
    const channels = profile instanceof PDFRawStream ? profile.dict.lookupMaybe(name("N"), PDFNumber)?.asNumber() : undefined;
    if (channels !== 3) gruende.add("Das PDF verwendet keinen passenden RGB-Ausgabe-Farbraum.");
  }

  for (const [, object] of document.context.enumerateIndirectObjects()) {
    const streamContent =
      object instanceof PDFRawStream
        ? (() => {
            // ICCBased-Farbräume tragen die Kanalzahl im Profilstream; N=4 ist CMYK,
            // auch wenn der Seiteninhalt selbst keinen /DeviceCMYK-Operator enthält.
            if (object.dict.lookupMaybe(name("N"), PDFNumber)?.asNumber() === 4) {
              gruende.add("Das PDF enthält CMYK-Farben, die nicht zum RGB-Ausgabe-Farbraum passen.");
            }
            try {
              return new TextDecoder().decode(decodePDFRawStream(object).decode());
            } catch {
              // Nicht lesbare Streams werden später beim Setzen abgelehnt.
              return "";
            }
          })()
        : "";
    const content = object.toString() + streamContent;
    if (content.includes("/DeviceCMYK") || content.includes("/CalCMYK")) {
      gruende.add("Das PDF enthält CMYK-Farben, die nicht zum RGB-Ausgabe-Farbraum passen.");
      break;
    }
  }

  for (const page of document.getPages()) {
    const resources = page.node.Resources();
    if (resources && hatNichtEingebetteteSchrift(document, resources)) gruende.add("Mindestens eine Schrift ist nicht in das PDF eingebettet.");

    const annots = page.node.Annots();
    for (const [, reference] of annots?.asArray().entries() ?? []) {
      const annot = document.context.lookup(reference, PDFDict);
      const subtype = annot.lookupMaybe(name("Subtype"), PDFName);
      const flags = annot.lookupMaybe(name("F"), PDFNumber)?.asNumber() ?? 0;
      const action = lookupDict(annot, "A");
      const uri = action?.lookupMaybe(name("URI"), PDFString)?.decodeText();
      const type = action?.lookupMaybe(name("S"), PDFName);
      if (subtype?.toString() !== "/Link" || !(flags & 4) || type?.toString() !== "/URI" || !/^(https?:|mailto:)/i.test(uri ?? "")) {
        gruende.add("Das PDF enthält Formular- oder andere Annotationen statt druckbarer Web- und E-Mail-Links.");
        break;
      }
    }
  }

  if (document.getPageCount() === 0) {
    gruende.add("Das PDF enthält keine Seite zum Einbinden.");
  } else {
    try {
      const probe = await PDFDocument.create();
      await probe.embedPdf(bytes, [0]);
    } catch {
      gruende.add("Die erste PDF-Seite lässt sich nicht verlustfrei einbinden.");
    }
  }

  return { geeignet: gruende.size === 0, gruende: [...gruende] };
}

/** Legt die erste PDF-Seite unter Typsts Seiten; eigene Layouts durchlaufen denselben Nachbearbeitungsschritt. */
export async function briefpapierUnterlegen(
  pdf: Uint8Array,
  briefpapier: Uint8Array,
  options?: Pick<LetterheadOptions, "backgroundPages">,
): Promise<Uint8Array> {
  const ziel = await PDFDocument.load(pdf, { updateMetadata: false });
  const quelle = await PDFDocument.load(briefpapier, { updateMetadata: false });
  const quelleSeite = quelle.getPages()[0];
  if (!quelleSeite) throw new Error("Das PDF-Briefpapier enthält keine einbindbare Seite.");
  const [kopierteQuelle] = await ziel.copyPages(quelle, [0]);
  if (!kopierteQuelle) throw new Error("Das PDF-Briefpapier enthält keine einbindbare Seite.");
  const quellengroesse = quelleSeite.getSize();
  const quellenseite = quelleSeite.getMediaBox();
  const seiten = ziel.getPages();
  const nurErste = options?.backgroundPages !== "alle";

  for (const [index, seite] of seiten.entries()) {
    if (nurErste && index > 0) continue;
    const zielgroesse = seite.getSize();
    const zielseite = seite.getMediaBox();
    const scale = Math.min(zielgroesse.width / quellengroesse.width, zielgroesse.height / quellengroesse.height);
    const width = quellengroesse.width * scale;
    const height = quellengroesse.height * scale;
    const x = (zielgroesse.width - width) / 2;
    const y = (zielgroesse.height - height) / 2;
    const resources = seite.node.Resources() ?? ziel.context.obj({});
    seite.node.set(PDFName.of("Resources"), resources);
    const replacements = mergeBackgroundResources(resources, kopierteQuelle.node.Resources() ?? ziel.context.obj({}), `Briefpapier${index + 1}`);
    const backgroundContent = renameResourceOperands(pageContents(ziel, kopierteQuelle), replacements);
    const positionX = zielseite.x + x - quellenseite.x * scale;
    const positionY = zielseite.y + y - quellenseite.y * scale;
    const stream = ziel.context.register(
      ziel.context.stream(new TextEncoder().encode(`q ${scale} 0 0 ${scale} ${positionX} ${positionY} cm\n${backgroundContent}\nQ`)),
    );
    const contents = seite.node.Contents();
    if (contents instanceof PDFArray) contents.insert(0, stream);
    else if (contents) {
      const originalStream = contents instanceof PDFRef ? contents : ziel.context.register(contents);
      seite.node.set(PDFName.of("Contents"), ziel.context.obj([stream, originalStream]));
    } else seite.node.set(PDFName.of("Contents"), ziel.context.obj([stream]));

    const annots = quelleSeite.node.Annots();
    for (const [, reference] of annots?.asArray().entries() ?? []) {
      const annot = quelle.context.lookup(reference, PDFDict);
      const rect = annot.lookupMaybe(PDFName.of("Rect"), PDFArray);
      const action = lookupDict(annot, "A");
      const uri = action?.lookupMaybe(PDFName.of("URI"), PDFString)?.decodeText();
      if (!rect || !uri) continue;
      const [x1, y1, x2, y2] = rect.asArray().map((value) => quelle.context.lookup(value, PDFNumber).asNumber());
      const underlayUri = /^(https?:|mailto:)/i.test(uri) ? uri : undefined;
      if (!underlayUri) continue;
      const scaleX = width / quellengroesse.width;
      const scaleY = height / quellengroesse.height;
      const copied = ziel.context.obj({
        Type: "Annot",
        Subtype: "Link",
        Rect: [
          zielseite.x + x + (x1! - quellenseite.x) * scaleX,
          zielseite.y + y + (y1! - quellenseite.y) * scaleY,
          zielseite.x + x + (x2! - quellenseite.x) * scaleX,
          zielseite.y + y + (y2! - quellenseite.y) * scaleY,
        ],
        Border: [0, 0, 0],
        F: 4,
        A: { S: "URI", URI: PDFString.of(underlayUri) },
      });
      seite.node.addAnnot(ziel.context.register(copied));
    }
  }
  return ziel.save({ useObjectStreams: false });
}

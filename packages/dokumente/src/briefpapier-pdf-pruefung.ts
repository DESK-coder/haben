import { inflateSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFString, type PDFObject, type PDFRef } from "pdf-lib";
import { hatUnsichereBriefpapierAktion } from "./briefpapier-pdf-aktionen.ts";

export interface BriefpapierPruefung {
  geeignet: boolean;
  gruende: string[];
}

const name = (value: string) => PDFName.of(value);
export const MAX_BRIEFPAPIER_PDF_BYTES = 2 * 1024 * 1024;
export const MAX_BRIEFPAPIER_PDF_OBJEKTE = 10_000;
export const MAX_BRIEFPAPIER_PDF_SEITEN = 50;
export const MAX_STREAM_PRUEFUNG = 8 * 1024 * 1024;
const lookupDict = (dict: PDFDict | undefined, key: string): PDFDict | undefined => dict?.lookupMaybe(name(key), PDFDict);

/** Erkennt CMYK-Farboperatoren, nicht aber Treffer in Kommentaren, Strings oder Inline-Bilddaten. */
function hatCmykOperator(content: string): boolean {
  const operands: string[] = [];
  // let: Der PDF-Inhaltsparser bewegt den Cursor nur vorwärts durch den Stream.
  let index = 0;
  while (index < content.length) {
    const current = content[index]!;
    if (/\s|\0/.test(current)) {
      index++;
      continue;
    }
    if (current === "%") {
      while (index < content.length && content[index] !== "\n" && content[index] !== "\r") index++;
      continue;
    }
    if (current === "(") {
      // let: Verschachtelte Klammern und Escape-Zeichen bestimmen das Ende des Textliterals.
      let depth = 1;
      for (index++; index < content.length && depth > 0; index++) {
        if (content[index] === "\\") index++;
        else if (content[index] === "(") depth++;
        else if (content[index] === ")") depth--;
      }
      operands.push("string");
      continue;
    }
    if (current === "<" && content[index + 1] !== "<") {
      const end = content.indexOf(">", index + 1);
      index = end < 0 ? content.length : end + 1;
      operands.push("string");
      continue;
    }
    if (current === "/") {
      index++;
      while (index < content.length && !/[\s\0()[\]<>/%]/.test(content[index]!)) index++;
      operands.push("name");
      continue;
    }
    if ("[]{}<>".includes(current)) {
      index++;
      continue;
    }

    const start = index;
    while (index < content.length && !/[\s\0()[\]<>/%]/.test(content[index]!)) index++;
    const token = content.slice(start, index);
    if (!token) {
      index++;
      continue;
    }
    if (
      (token === "k" || token === "K") &&
      operands.slice(-4).length === 4 &&
      operands.slice(-4).every((operand) => /^[-+]?(?:\d*\.\d+|\d+\.?\d*)$/.test(operand))
    ) {
      return true;
    }
    if (token === "BI") {
      const id = /(?:^|\s)ID(?:\s|$)/g;
      id.lastIndex = index;
      const marker = id.exec(content);
      if (!marker) return false;
      const dataStart = id.lastIndex;
      // let: Die Suche nach dem EI-Delimiter läuft bis zum ersten zulässigen Treffer.
      let end = content.indexOf("EI", dataStart);
      while (end >= 0) {
        const whitespaceBefore = [0, 9, 10, 12, 13, 32].includes(content.charCodeAt(end - 1));
        const next = content[end + 2];
        const whitespaceAfter = next === undefined || [0, 9, 10, 12, 13, 32].includes(content.charCodeAt(end + 2));
        const delimiterAfter = next !== undefined && "()<>[]{}/%".includes(next);
        if (whitespaceBefore && (whitespaceAfter || delimiterAfter)) break;
        end = content.indexOf("EI", end + 2);
      }
      if (end < 0) return false;
      index = end + 2;
      operands.length = 0;
      continue;
    }
    if (/^[-+]?(?:\d*\.\d+|\d+\.?\d*)$/.test(token)) operands.push(token);
    else {
      operands.length = 0;
      if (token !== "true" && token !== "false" && token !== "null") operands.push(token);
    }
  }
  return false;
}

/** Entpackt nur unterstützte Inhaltsstreams und begrenzt die Gesamtmenge pro PDF. */
export function streamFuerPruefung(stream: PDFRawStream, verbleibend: number): { bytes: Uint8Array; verbraucht: number } | undefined {
  const filter = stream.dict.get(name("Filter"));
  if (filter === undefined) {
    if (stream.contents.length > verbleibend) throw new Error("Das PDF überschreitet das Limit für die Stream-Prüfung.");
    return { bytes: stream.contents, verbraucht: stream.contents.byteLength };
  }
  const filters = filter instanceof PDFName ? [filter] : filter instanceof PDFArray ? filter.asArray() : [];
  if (!filters.length || filters.some((entry) => !(entry instanceof PDFName) || !["/FlateDecode", "/Fl"].includes(entry.toString()))) {
    return undefined;
  }

  return filters.reduce(
    (state) => {
      try {
        const bytes = inflateSync(state.bytes, { maxOutputLength: verbleibend - state.verbraucht });
        return { bytes, verbraucht: state.verbraucht + bytes.byteLength };
      } catch {
        throw new Error("Das PDF überschreitet das Limit für die Stream-Prüfung.");
      }
    },
    { bytes: stream.contents, verbraucht: 0 },
  );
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
    const type3 = font.lookupMaybe(name("Subtype"), PDFName)?.toString() === "/Type3";
    const descendant = font.lookupMaybe(name("DescendantFonts"), PDFArray)?.lookupMaybe(0, PDFDict);
    const descriptor = lookupDict(font, "FontDescriptor") ?? lookupDict(descendant, "FontDescriptor");
    // PDF Reference, Tabelle 5.9: CharProcs ist erforderlich; ISO 19005-1:2005, 6.3.4, Anmerkung 2: Type-3-Glyphenprogramme stecken darin.
    if (type3 ? !lookupDict(font, "CharProcs") : !descriptor || !["FontFile", "FontFile2", "FontFile3"].some((key) => descriptor.has(name(key)))) {
      return true;
    }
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
  if (bytes.byteLength > MAX_BRIEFPAPIER_PDF_BYTES) {
    return { geeignet: false, gruende: ["Das PDF darf höchstens 2 MB groß sein."] };
  }
  const document = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false }).catch(() => undefined);
  if (!document) {
    return { geeignet: false, gruende: ["Das PDF ist beschädigt oder verschlüsselt."] };
  }

  // Erst die Größen des geladenen Objektgraphen prüfen, dann Streams, Aktionen und Schriften durchlaufen.
  const objekte = document.context.enumerateIndirectObjects();
  if (objekte.length > MAX_BRIEFPAPIER_PDF_OBJEKTE) {
    return { geeignet: false, gruende: ["Das PDF enthält zu viele Objekte, um es sicher zu prüfen."] };
  }
  const seiten = document.getPageCount();
  if (seiten > MAX_BRIEFPAPIER_PDF_SEITEN) {
    return { geeignet: false, gruende: ["Das PDF enthält zu viele Seiten, um es sicher zu prüfen (höchstens 50)."] };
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

  pruefeStreams(objekte, gruende);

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

function pruefeStreams(objekte: Array<[PDFRef, PDFObject]>, gruende: Set<string>): void {
  // let: Alle Streams des PDFs teilen ein Budget, das nach jeder Dekompression sinkt.
  let verbleibendesStreamLimit = MAX_STREAM_PRUEFUNG;
  for (const [, object] of objekte) {
    const streamContent =
      object instanceof PDFRawStream
        ? (() => {
            // ICCBased-Farbräume tragen die Kanalzahl im Profilstream; N=4 ist CMYK,
            // auch wenn der Seiteninhalt selbst keinen /DeviceCMYK-Operator enthält.
            if (object.dict.lookupMaybe(name("N"), PDFNumber)?.asNumber() === 4) {
              gruende.add("Das PDF enthält CMYK-Farben, die nicht zum RGB-Ausgabe-Farbraum passen.");
            }
            const gepruefterStream = streamFuerPruefung(object, verbleibendesStreamLimit);
            if (!gepruefterStream) {
              if (object.dict.lookupMaybe(name("Subtype"), PDFName)?.toString() !== "/Image") {
                gruende.add("Das PDF enthält einen Stream, der nicht sicher geprüft werden kann.");
              }
              return "";
            }
            verbleibendesStreamLimit -= gepruefterStream.verbraucht;
            return new TextDecoder().decode(gepruefterStream.bytes);
          })()
        : "";
    const content = object.toString() + streamContent;
    if (content.includes("/DeviceCMYK") || content.includes("/CalCMYK") || (object instanceof PDFRawStream && hatCmykOperator(streamContent))) {
      gruende.add("Das PDF enthält CMYK-Farben, die nicht zum RGB-Ausgabe-Farbraum passen.");
      break;
    }
  }
}

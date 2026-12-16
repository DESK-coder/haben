import { inflateSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFString, type PDFObject, type PDFRef } from "pdf-lib";
import { hatCmykOperator, parseContent } from "./briefpapier-pdf-inhalt.ts";
import { hatFehlendenType3CharProc as type3HatFehlendenCharProc } from "./briefpapier-pdf-type3.ts";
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

  const gepruefteStreams = pruefeStreams(objekte, gruende);

  for (const page of document.getPages()) {
    const resources = page.node.Resources() ?? document.context.obj({});
    if (hatNichtEingebetteteSchrift(document, resources) || hatFehlendenType3CharProc(document, page.node.Contents(), resources, gepruefteStreams)) {
      gruende.add("Mindestens eine Schrift ist nicht in das PDF eingebettet.");
    }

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

function bytesAlsInhalt(bytes: Uint8Array): string {
  const teile: string[] = [];
  // let: index verarbeitet begrenzte Streambytes in Blöcken ohne Argumentlimit zu überschreiten.
  for (let index = 0; index < bytes.length; index += 8_192) teile.push(String.fromCharCode(...bytes.subarray(index, index + 8_192)));
  return teile.join("");
}

function streamsAusObjekt(document: PDFDocument, contents: PDFObject | undefined): PDFRawStream[] {
  if (!contents) return [];
  const objects = contents instanceof PDFArray ? contents.asArray() : [contents];
  return objects.map((object) => document.context.lookup(object)).filter((object): object is PDFRawStream => object instanceof PDFRawStream);
}

function enthaeltType3Font(document: PDFDocument, resources: PDFDict): boolean {
  return [...(lookupDict(resources, "Font")?.entries() ?? [])].some(([, reference]) => {
    const font = document.context.lookup(reference, PDFDict);
    return font.lookupMaybe(name("Subtype"), PDFName)?.toString() === "/Type3";
  });
}

function untergeordneteInhaltsstreams(document: PDFDocument, resources: PDFDict): Array<{ stream: PDFRawStream; resources: PDFDict }> {
  const result: Array<{ stream: PDFRawStream; resources: PDFDict }> = [];
  for (const category of ["XObject", "Pattern"]) {
    for (const [, reference] of lookupDict(resources, category)?.entries() ?? []) {
      const object = document.context.lookup(reference);
      if (!(object instanceof PDFRawStream)) continue;
      const childResources = lookupDict(object.dict, "Resources");
      if (childResources) result.push({ stream: object, resources: childResources });
    }
  }
  const graphicsStates = lookupDict(resources, "ExtGState");
  for (const [, reference] of graphicsStates?.entries() ?? []) {
    const state = document.context.lookup(reference, PDFDict);
    const softMaskRef = state.get(name("SMask"));
    const softMask = softMaskRef ? document.context.lookup(softMaskRef) : undefined;
    if (!(softMask instanceof PDFDict)) continue;
    const groupRef = softMask.get(name("G"));
    const stream = groupRef ? document.context.lookup(groupRef) : undefined;
    if (!(stream instanceof PDFRawStream)) continue;
    const childResources = lookupDict(stream.dict, "Resources");
    if (childResources) result.push({ stream, resources: childResources });
  }
  return result;
}

function hatFehlendenType3CharProc(
  document: PDFDocument,
  contents: PDFObject | undefined,
  resources: PDFDict,
  streamBytes: ReadonlyMap<PDFRawStream, Uint8Array>,
  besucht = new Set<PDFRawStream>(),
): boolean {
  const streams = streamsAusObjekt(document, contents).filter((stream) => !besucht.has(stream));
  for (const stream of streams) besucht.add(stream);
  const inhalt = streams
    .map((stream) => streamBytes.get(stream))
    .filter((bytes): bytes is Uint8Array => bytes !== undefined)
    .map(bytesAlsInhalt)
    .join("\n");
  const hatType3 = enthaeltType3Font(document, resources);
  const pruefung = parseContent(
    inhalt,
    hatType3 ? (font, chars) => type3HatFehlendenCharProc(document, resources, font, chars) : undefined,
    (font) => !lookupDict(resources, "Font")?.has(name(font)),
  );
  if (pruefung.missingGlyph || pruefung.missingFont || pruefung.ungueltig) return true;
  return untergeordneteInhaltsstreams(document, resources).some(({ stream, resources: childResources }) =>
    hatFehlendenType3CharProc(document, stream, childResources, streamBytes, besucht),
  );
}

function pruefeStreams(objekte: Array<[PDFRef, PDFObject]>, gruende: Set<string>): Map<PDFRawStream, Uint8Array> {
  // let: Alle Streams des PDFs teilen ein Budget, das nach jeder Dekompression sinkt.
  let verbleibendesStreamLimit = MAX_STREAM_PRUEFUNG;
  const gepruefteStreamBytes = new Map<PDFRawStream, Uint8Array>();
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
            gepruefteStreamBytes.set(object, gepruefterStream.bytes);
            return new TextDecoder().decode(gepruefterStream.bytes);
          })()
        : "";
    const content = object.toString() + streamContent;
    if (content.includes("/DeviceCMYK") || content.includes("/CalCMYK") || (object instanceof PDFRawStream && hatCmykOperator(streamContent))) {
      gruende.add("Das PDF enthält CMYK-Farben, die nicht zum RGB-Ausgabe-Farbraum passen.");
      break;
    }
  }
  return gepruefteStreamBytes;
}

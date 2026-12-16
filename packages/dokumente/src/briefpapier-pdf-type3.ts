import { PDFArray, PDFDict, type PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";

const name = (value: string) => PDFName.of(value);
const glyphNames = [
  "space",
  "exclam",
  "quotedbl",
  "numbersign",
  "dollar",
  "percent",
  "ampersand",
  "quoteright",
  "parenleft",
  "parenright",
  "asterisk",
  "plus",
  "comma",
  "hyphen",
  "period",
  "slash",
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "colon",
  "semicolon",
  "less",
  "equal",
  "greater",
  "question",
  "at",
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
  "bracketleft",
  "backslash",
  "bracketright",
  "asciicircum",
  "underscore",
  "quoteleft",
  ..."abcdefghijklmnopqrstuvwxyz".split(""),
  "braceleft",
  "bar",
  "braceright",
  "asciitilde",
];

function nameForCode(document: PDFDocument, font: PDFDict, code: number): string | undefined {
  const encodingValue = font.get(name("Encoding"));
  if (!encodingValue) return undefined;
  const encoding = document.context.lookup(encodingValue);
  const dictionary = encoding instanceof PDFDict ? encoding : undefined;
  const base = (dictionary?.lookupMaybe(name("BaseEncoding"), PDFName) ?? (encoding instanceof PDFName ? encoding : name("StandardEncoding"))).toString();
  const differencesValue = dictionary?.get(name("Differences"));
  const differences = differencesValue ? document.context.lookup(differencesValue, PDFArray) : undefined;
  let next = -1;
  for (const reference of differences?.asArray() ?? []) {
    const value = document.context.lookup(reference);
    if (value instanceof PDFNumber) next = value.asNumber();
    else if (value instanceof PDFName) {
      if (next === code) return value.toString().slice(1);
      next++;
    }
  }
  if (code < 32 || code > 126) return undefined;
  if (code === 39 && base === "/WinAnsiEncoding") return "quotesingle";
  return glyphNames[code - 32];
}

/** Prüft alle Zeichen, die ein Textoperator in einer Type-3-Schrift tatsächlich zeigt. */
export function hatFehlendenType3CharProc(document: PDFDocument, resources: PDFDict, fontResource: string, bytes: number[]): boolean {
  const fontRef = resources.lookupMaybe(name("Font"), PDFDict)?.get(name(fontResource));
  const font = fontRef ? document.context.lookup(fontRef, PDFDict) : undefined;
  if (font?.lookupMaybe(name("Subtype"), PDFName)?.toString() !== "/Type3") return false;
  const charProcs = font.lookupMaybe(name("CharProcs"), PDFDict);
  if (!charProcs) return true;
  return bytes.some((code) => {
    const glyphName = nameForCode(document, font, code);
    const glyph = glyphName ? charProcs.get(name(glyphName)) : undefined;
    return !glyph || !(document.context.lookup(glyph) instanceof PDFRawStream);
  });
}

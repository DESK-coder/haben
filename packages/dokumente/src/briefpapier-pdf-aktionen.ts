import { PDFArray, PDFDict, PDFName, PDFRawStream, type PDFDocument, type PDFObject } from "pdf-lib";

const name = (value: string) => PDFName.of(value);

/** Sucht Aktionen auch in direkt eingebetteten Wörterbüchern wie `/A /Next`. */
export function hatUnsichereBriefpapierAktion(document: PDFDocument): boolean {
  const pending: PDFObject[] = [document.catalog];
  pending.push(...document.context.enumerateIndirectObjects().map(([, object]) => object));
  const besucht = new Set<PDFObject>();

  while (pending.length > 0) {
    const reference = pending.pop();
    if (!reference) continue;
    const object = document.context.lookup(reference);
    if (!object || besucht.has(object)) continue;
    besucht.add(object);

    if (object instanceof PDFRawStream) {
      pending.push(object.dict);
      continue;
    }
    if (object instanceof PDFArray) {
      pending.push(...object.asArray());
      continue;
    }
    if (!(object instanceof PDFDict)) continue;

    const action = object.lookupMaybe(name("S"), PDFName);
    if (
      object.has(name("AA")) ||
      object.has(name("OpenAction")) ||
      object.has(name("JavaScript")) ||
      object.has(name("JS")) ||
      action?.toString() === "/JavaScript"
    ) {
      return true;
    }
    pending.push(...object.entries().map(([, value]) => value));
  }
  return false;
}

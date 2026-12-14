import { briefpapierUnterlegen, type Letterhead } from "@haben/dokumente";

/** Wendet ein PDF-Briefpapier auf jedes Ergebnis des eingebauten oder eigenen Layouts an. */
export async function mitBriefpapier<T>(result: T, letterhead: Letterhead): Promise<T> {
  if (!letterhead.backgroundPdf) return result;
  const pdf = (bytes: Uint8Array) => briefpapierUnterlegen(bytes, letterhead.backgroundPdf!, letterhead.options);
  if (result instanceof Uint8Array) return (await pdf(result)) as T;
  if (result && typeof result === "object" && "pdf" in result && result.pdf instanceof Uint8Array) {
    return { ...result, pdf: await pdf(result.pdf) } as T;
  }
  return result;
}

import { describe, expect, it } from "vitest";
import { inspectBackgroundUpload } from "./background.ts";

function pdfMitUebergrosserSeite(): Uint8Array {
  const objekte = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 1000000 1000000] /Resources << >> >> endobj",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objekte.map((objekt) => {
    const offset = new TextEncoder().encode(pdf).byteLength;
    pdf += `${objekt}\n`;
    return offset;
  });
  const xref = new TextEncoder().encode(pdf).byteLength;
  pdf += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${offset.toString().padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

describe("PDF-Briefpapier-Vorschau", () => {
  it("lehnt eine PDF-Seite ab, deren Bild die sichere Vorschaugrenze überschreitet", async () => {
    const upload = pdfMitUebergrosserSeite();

    await expect(inspectBackgroundUpload(upload)).rejects.toThrow("nicht sicher als Bild umwandeln");
  });
});

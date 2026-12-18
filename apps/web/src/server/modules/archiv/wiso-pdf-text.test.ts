import { spawnSync } from "node:child_process";
import { NodeCompiler } from "@myriaddreamin/typst-ts-node-compiler";
import { expect, it } from "vitest";
import { wisoPageTexts } from "./wiso-pdf-text.ts";

it.skipIf(spawnSync("pdftotext", ["-v"]).status !== 0)("erhält die Spaltenpositionen der WISO-Liste und meldet weitere Seiten", async () => {
  const pdf = NodeCompiler.create().pdf({
    mainFileContent: `#grid(columns: (60mm, 50mm), [Name, Anschrift], [Telefon], [0001, Muster], [0123456])
#pagebreak()
Zweite Seite`,
  });
  const result = await wisoPageTexts(pdf, 1);
  expect(result?.truncated).toBe(true);
  expect(result?.pages).toHaveLength(1);
  const [kopf, zeile] = result!.pages[0]!.split("\n");
  expect(kopf).toMatch(/Anschrift {2,}Telefon/);
  expect(zeile!.indexOf("0123456")).toBe(kopf!.indexOf("Telefon"));
});

import { createPdfReader } from "@speicherstadt/pdf";
import { expect, it, vi } from "vitest";
import { schliesseBelegseiten, vorschaubild } from "./belegseiten.ts";
import { textPdf } from "./test-text-pdf.ts";
import { ersteSeite } from "./vorschaubild.ts";

vi.mock("../../db/index.ts", () => ({ db: {}, schema: {} }));
vi.mock("../../env.ts", () => ({ env: () => ({}) }));
vi.mock("../../storage.ts", () => ({}));

it("bricht beim Schließen auch das dritte, noch wartende Listenbild ab", async () => {
  const lauf = Promise.allSettled(["a", "b", "c"].map((key) => vorschaubild(key, async () => textPdf(["Test"]))));
  schliesseBelegseiten();
  const status = (await lauf).map((ergebnis) => ergebnis.status);
  schliesseBelegseiten();
  expect(status).toEqual(["rejected", "rejected", "rejected"]);
});

it("bricht das laufende Vorschaubild schon beim Laden ab", async () => {
  const leser = createPdfReader();
  const ende = new AbortController();
  try {
    const load = () => {
      ende.abort();
      return textPdf(["Test"]);
    };
    await expect(ersteSeite(leser, { key: "a", load }, ende.signal)).rejects.toMatchObject({ code: "aborted" });
  } finally {
    leser.close();
  }
});

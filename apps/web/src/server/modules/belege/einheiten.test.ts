import type { BasisPoints, Cents } from "@haben/core";
import { describe, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import type { dauerbelegInputSchema } from "./dauerbelege.ts";
import type { documentInputSchema } from "./beleg-schema.ts";

// Geprüft im Typecheck (`bun run typecheck`), zur Laufzeit tut expectTypeOf nichts (#1132).
describe("Einheiten in den Eingaben der Belege", () => {
  it("Netto der Positionen in Cent, Abzugsanteil in Basispunkten", () => {
    expectTypeOf<z.output<typeof documentInputSchema>["positions"][number]["net"]>().toEqualTypeOf<Cents>();
    expectTypeOf<z.output<typeof documentInputSchema>["vorsteuerAnteil"]>().toEqualTypeOf<BasisPoints | null>();
    expectTypeOf<z.output<typeof dauerbelegInputSchema>["amounts"][number]["taxRate"]>().toMatchTypeOf<BasisPoints>();
    expectTypeOf<z.output<typeof dauerbelegInputSchema>["amounts"][number]["description"]>().toEqualTypeOf<string>();
  });

  it("die Eingabe bleibt eine Zahl", () => {
    expectTypeOf<NonNullable<z.input<typeof documentInputSchema>["positions"]>[number]["net"]>().toEqualTypeOf<number>();
  });
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NurFuerAndere, VertriebContext } from "./use-rolle.tsx";

const rendern = (vertrieb: boolean) =>
  renderToStaticMarkup(createElement(VertriebContext, { value: vertrieb }, createElement(NurFuerAndere, null, "Kunden anlegen")));

describe("Wege, die „vertrieb“ nur zurückwerfen (#607)", () => {
  it("fehlen der Rolle und stehen sonst da", () => {
    expect(rendern(true)).toBe("");
    expect(rendern(false)).toBe("Kunden anlegen");
  });
});

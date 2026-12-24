import { beforeEach, expect, it, vi } from "vitest";
import { umsaetzeZumBeleg, umsaetzeZumGespeichertenBeleg } from "../modules/bank/index.ts";
import { getBelegUmsaetze } from "./beleg-umsaetze.ts";

// Der Test führt den registrierten Handler aus und ersetzt die HTTP-Laufzeit.
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => ({ middleware: () => ({ validator: () => ({ handler: (handler: unknown) => handler }) }) }),
}));
vi.mock("../middleware.ts", () => ({ readMiddleware: {} }));
vi.mock("../modules/bank/index.ts", () => ({ umsaetzeZumBeleg: vi.fn(), umsaetzeZumGespeichertenBeleg: vi.fn() }));

const data = {
  ...{ id: "38760000-0000-4000-8000-000000000001", supplierName: "Fachbuch Musterstadt", supplierContactId: null, invoiceNumber: "F-2001" },
  ...{ documentDate: "2026-12-03", dueDate: null, gross: 123_456, payment: "bank" as const },
};
const anfrage = (role: "inhaber" | "steuerberatung") =>
  (getBelegUmsaetze as unknown as (a: unknown) => unknown)({ data, context: { user: { id: "nutzer-3876", role } } });
beforeEach(() => vi.clearAllMocks());

it("die Steuerberatung kann nicht mit einem selbst gewählten Betrag nach Umsätzen fragen (#3876)", async () => {
  await anfrage("steuerberatung");
  expect(umsaetzeZumBeleg).not.toHaveBeenCalled();
  expect(umsaetzeZumGespeichertenBeleg).toHaveBeenCalledWith(data.id);
});

it("für den Inhaber zählt, was im Formular steht", async () => {
  await anfrage("inhaber");
  expect(umsaetzeZumBeleg).toHaveBeenCalledWith(data);
  expect(umsaetzeZumGespeichertenBeleg).not.toHaveBeenCalled();
});

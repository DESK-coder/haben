import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { umsaetzeZumBeleg, umsaetzeZumGespeichertenBeleg } from "../modules/bank/index.ts";
import { readMiddleware } from "../middleware.ts";

/** Bankumsätze, die zu den Eingaben im Belegformular passen (#3876), auch vor dem Speichern; für die Steuerberatung zum gespeicherten Beleg */
export const getBelegUmsaetze = createServerFn({ method: "GET" })
  .middleware([readMiddleware])
  .validator(
    z.object({
      id: z.uuid(),
      supplierName: z.string().max(200),
      supplierContactId: z.uuid().nullable(),
      invoiceNumber: z.string().max(100),
      documentDate: z.iso.date(),
      dueDate: z.iso.date().nullable(),
      gross: z.number().int(),
      payment: z.enum(["bank", "privat", "kasse"]),
    }),
  )
  .handler(({ data, context }) => (context.user.role === "inhaber" ? umsaetzeZumBeleg(data) : umsaetzeZumGespeichertenBeleg(data.id)));

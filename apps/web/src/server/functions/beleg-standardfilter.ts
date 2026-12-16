import { createServerFn } from "@tanstack/react-start";
import { standardFilter } from "../../lib/belegliste.ts";
import { readMiddleware } from "../middleware.ts";
import { countDocuments } from "../modules/belege/index.ts";

/** Womit die Belegliste ohne Filter in der Adresse öffnet (#2872): „Zu prüfen“, solange Belege warten, sonst „Alle“ */
export const getBelegStandardfilter = createServerFn({ method: "GET" })
  .middleware([readMiddleware])
  .handler(async () => standardFilter(await countDocuments({ status: "neu" })));

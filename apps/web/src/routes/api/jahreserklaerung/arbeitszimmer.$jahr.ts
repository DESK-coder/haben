import { createFileRoute } from "@tanstack/react-router";
import { lesend } from "../../../server/lese-route.ts";
import { fileResponse } from "../../../server/file-response.ts";
import { yearSchema } from "../../../server/functions/schemas.ts";
import { arbeitszimmerAufstellungDatei } from "../../../server/modules/jahreserklaerung/index.ts";
import { today } from "../../../server/today.ts";

/**
 * Jahresaufstellung des häuslichen Arbeitszimmers als PDF (#2934): /api/jahreserklaerung/arbeitszimmer/2026. Sie entsteht
 * beim Abruf aus Journal und Belegen und liegt nirgends ab; ein Jahr ohne Aufwendungen und ohne Pauschale hat keine.
 */
export const Route = createFileRoute("/api/jahreserklaerung/arbeitszimmer/$jahr")({
  server: {
    handlers: {
      GET: lesend<"jahr">(async ({ params }) => {
        const year = yearSchema.safeParse(Number(params.jahr));
        if (!year.success) return new Response("Nicht gefunden", { status: 404 });
        const datei = await arbeitszimmerAufstellungDatei(year.data, today());
        if (!datei) return new Response("Für dieses Jahr gibt es keine Jahresaufstellung des Arbeitszimmers.", { status: 404 });
        return fileResponse(datei.pdf, { mimeType: "application/pdf", filename: datei.filename }, true);
      }),
    },
  },
});

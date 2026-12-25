import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { requireUser } from "../../../server/rollen.ts";
import { fileResponse } from "../../../server/file-response.ts";
import { DraftPdfError, timesheetDraftPdf } from "../../../server/modules/rechnungen/index.ts";

/**
 * Stundennachweis zu einem Rechnungsentwurf mit dem Vermerk „ENTWURF“: /api/entwurf/stundennachweis/<id> mit der Id der
 * Rechnung, mit ?download als Datei (#2397); ohne Leistungseinträge 404. Nur für den Inhaber wie der Entwurf selbst
 * (rechnung.$id.ts).
 */
export const Route = createFileRoute("/api/entwurf/stundennachweis/$id")({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const user = await requireUser(request, "verkauf");
        if (user instanceof Response) return user;
        const id = z.uuid().safeParse(params.id);
        if (!id.success) return new Response("Nicht gefunden", { status: 404 });
        try {
          const file = await timesheetDraftPdf(id.data);
          if (!file) return new Response("Nicht gefunden", { status: 404 });
          return fileResponse(file.pdf, { mimeType: "application/pdf", filename: file.filename }, new URL(request.url).searchParams.has("download"));
        } catch (error) {
          if (error instanceof DraftPdfError) return new Response(error.message, { status: 409 });
          throw error;
        }
      },
    },
  },
});

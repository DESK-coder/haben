import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { UserError } from "../errors.ts";
import { MAX_DOCUMENT_SIZE } from "../grenzen.ts";
import { authMiddleware } from "../middleware.ts";
import { addAllocationFile } from "../modules/bank/index.ts";

export const uploadAllocationFile = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    if (!(data instanceof FormData)) throw new UserError("FormData erwartet");
    const id = z.uuid().safeParse(data.get("id"));
    if (!id.success) throw new UserError("Zuordnung fehlt.");
    const file = data.get("file");
    if (!(file instanceof File)) throw new UserError("Keine Datei ausgewählt.");
    if (file.size > MAX_DOCUMENT_SIZE) throw new UserError("Der Beleg ist größer als 20 MB.");
    return { id: id.data, file };
  })
  .handler(async ({ data, context }) => {
    await addAllocationFile(context.user.id, data.id, { bytes: new Uint8Array(await data.file.arrayBuffer()), filename: data.file.name });
    return { ok: true };
  });

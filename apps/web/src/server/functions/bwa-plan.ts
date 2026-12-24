import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware, readMiddleware } from "../middleware.ts";
import { planAendern, planAnlegen, planLaden, planLoeschen, planSchema } from "../modules/auswertungen/index.ts";

const jahr = z.number().int().min(1).max(9999);
const stand = { id: z.uuid(), version: z.number().int().min(1) };

/** Plan eines Wirtschaftsjahres (#1611); null, wenn es keinen gibt */
export const getBwaPlan = createServerFn({ method: "GET" })
  .middleware([readMiddleware])
  .validator(z.object({ jahr }))
  .handler(({ data }) => planLaden(data.jahr));

export const createBwaPlan = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ jahr, plan: planSchema }))
  .handler(({ data, context }) => planAnlegen(context.user.id, data.jahr, data.plan));

export const updateBwaPlan = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ ...stand, plan: planSchema }))
  .handler(({ data, context }) => planAendern(context.user.id, data.id, data.version, data.plan));

export const deleteBwaPlan = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object(stand))
  .handler(({ data, context }) => planLoeschen(context.user.id, data.id, data.version));

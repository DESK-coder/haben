import { asc, eq, inArray } from "drizzle-orm";
import { withActor } from "../../db/actor.ts";
import { db, schema } from "../../db/index.ts";
import { attachmentFileProblem, storeAttachmentFile, type AttachmentFile } from "../../pdf-anhang.ts";
import { BankError } from "./bank-error.ts";

/** Das externe PDF belegt den Erlös, ohne selbst einen offenen Posten oder eine zweite Buchung zu erzeugen. */
export async function addAllocationFile(actor: string, allocationId: string, file: AttachmentFile): Promise<void> {
  const problem = attachmentFileProblem(file);
  if (problem) throw new BankError(problem);
  await withActor(actor, async (tx) => {
    // Dieselbe Sperre wie reverseAllocationIn: Nach der Aufhebung lässt sich kein Beleg mehr hinzufügen.
    const a = schema.allocations;
    const [row] = await tx.select({ kind: a.kind, category: a.category, reversesId: a.reversesId }).from(a).where(eq(a.id, allocationId)).for("update");
    if (row?.kind !== "kategorie" || row.category !== "steuerfrei" || row.reversesId) {
      throw new BankError("Wähle eine steuerfreie Direktbuchung.");
    }
    const [reversed] = await tx.select({ id: a.id }).from(a).where(eq(a.reversesId, allocationId));
    if (reversed) throw new BankError("Die Zuordnung ist bereits aufgehoben.");
    const stored = await storeAttachmentFile(tx, file);
    const added = await tx
      .insert(schema.allocationFiles)
      .values({ allocationId, ...stored })
      .onConflictDoNothing()
      .returning({ id: schema.allocationFiles.id });
    if (!added.length) throw new BankError("Dieser Beleg ist der Buchung bereits zugeordnet.");
  });
}

export async function allocationFile(id: string) {
  const f = schema.allocationFiles;
  const [file] = await db.select({ filename: f.filename, sha256: f.sha256 }).from(f).where(eq(f.id, id));
  return file ?? null;
}

export async function allocationFiles(ids: string[]) {
  if (!ids.length) return [];
  const f = schema.allocationFiles;
  return db
    .select({ allocationId: f.allocationId, id: f.id, filename: f.filename })
    .from(f)
    .where(inArray(f.allocationId, ids))
    .orderBy(asc(f.createdAt), asc(f.id));
}

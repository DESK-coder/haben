import { documentOpen } from "@haben/core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { withActor } from "../../db/actor.ts";
import { schema, type Tx } from "../../db/index.ts";
import { allocateIn } from "../bank/index.ts";
import { gbrPartnerNumberSchema } from "../stammdaten/index.ts";
import { bookDocumentIn } from "./beleg-buchen.ts";
import type { BelegBuchenOptionen } from "./beleg-gesellschafter.ts";
import { DocumentError } from "./document-error.ts";

/*
 * Buchen und zuordnen in einer Transaktion: im Bankabgleich für Belege aus Dauerbelegen (dauerbelege-lauf.ts), auf der Seite des
 * Belegs für einen passenden Umsatz (#3876). Scheitert die Zuordnung, bleibt der Beleg ungebucht; sonst stünde die Vorsteuer im
 * Journal, obwohl der Nutzer nur eine Fehlermeldung sieht.
 */

type Beleg = typeof schema.documents.$inferSelect;

export interface BuchenUndZuordnen {
  documentId: string;
  transactionId: string;
  /** Gesellschafter bei einem Umsatz auf dem Privatkonto einer GbR, wie bei jeder Zuordnung dort Pflicht (#2771) */
  partnerNumber?: number | undefined;
}

/**
 * `pruefen` sieht den gesperrten Beleg vor dem Buchen und lehnt ab, was der Weg nicht darf; `ganz`: Der Umsatz muss noch ganz offen
 * sein und genau den Betrag des Belegs haben, weil die Seite ihn so gezeigt hat.
 */
export async function bucheUndOrdneZuIn(
  tx: Tx,
  { documentId, transactionId, partnerNumber }: BuchenUndZuordnen,
  { pruefen, ganz = false, buchen }: { pruefen: (doc: Beleg | undefined) => void; ganz?: boolean; buchen?: BelegBuchenOptionen },
): Promise<void> {
  // Sperren wie bei jeder Zuordnung: erst der Umsatz, dann der Beleg, beides vor dem ersten Schreiben (Audit-Kette)
  const [umsatz] = await tx
    .select({ amount: schema.bankTransactions.amount })
    .from(schema.bankTransactions)
    .where(eq(schema.bankTransactions.id, transactionId))
    .for("update");
  const [doc] = await tx.select().from(schema.documents).where(eq(schema.documents.id, documentId)).for("update");
  pruefen(doc);
  if (!doc) throw new DocumentError("Beleg nicht gefunden.");
  // Ein gebuchter Beleg aus einem Dauerbeleg wird nur noch zugeordnet; mit `version` meldet lockOpen ihn als gebucht
  if (doc.status !== "gebucht" || buchen) {
    await bookDocumentIn(tx, documentId, buchen);
    // Fremdwährung ohne veröffentlichten Kurs: Der Beleg wartet nur und hätte noch keinen Betrag in Euro
    const [stand] = await tx.select({ status: schema.documents.status }).from(schema.documents).where(eq(schema.documents.id, documentId));
    if (stand?.status !== "gebucht") throw new DocumentError("Der Umrechnungskurs des Monats fehlt in Haben. Ordne den Beleg zu, sobald er gebucht ist.");
  }
  const amount = documentOpen(doc.gross, 0);
  await allocateIn(tx, { kind: "document", transactionId, documentId, amount, partnerNumber, offen: ganz ? amount : undefined });
  // `offen` vergleicht nur den Rest, der auch nach einer Teilzuordnung passen kann; wirft, also wird alles zurückgerollt
  if (ganz && umsatz?.amount !== amount) {
    throw new DocumentError("Der Umsatz ist nicht mehr ganz offen. Gebucht wurde nichts. Lade die Seite neu und prüfe den Umsatz.");
  }
}

export const belegMitUmsatzSchema = z.object({
  id: z.uuid(),
  version: z.iso.datetime(),
  transactionId: z.uuid(),
  gbrPartnerNumber: gbrPartnerNumberSchema.optional(),
});

/** Seite des Belegs: den gezeigten Stand buchen und dem gewählten Umsatz zuordnen (#3876) */
export async function bookDocumentWithTransaction(actor: string, input: z.infer<typeof belegMitUmsatzSchema>): Promise<void> {
  const { id, transactionId, version, gbrPartnerNumber } = input;
  await withActor(actor, (tx) =>
    bucheUndOrdneZuIn(
      tx,
      { documentId: id, transactionId },
      {
        ganz: true,
        buchen: { version, ...(gbrPartnerNumber === undefined ? {} : { gbrPartnerNumber }) },
        pruefen: (doc) => {
          if (!doc) return;
          if (doc.payment !== "bank") throw new DocumentError("Einem Bankumsatz ordnest du nur Belege mit der Bezahlung „Über das Geschäftskonto“ zu.");
          // Kommt mit Kursdifferenz an; die bucht der Bankabgleich
          if (doc.currency !== "EUR") throw new DocumentError("Belege in Fremdwährung ordnest du nach dem Buchen im Bankabgleich zu.");
        },
      },
    ),
  );
}

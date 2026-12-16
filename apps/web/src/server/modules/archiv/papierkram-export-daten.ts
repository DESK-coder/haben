import type {
  ImportedTimeResult,
  PapierkramBankTransaction,
  PapierkramExportArticleResult,
  PapierkramExportDunning,
  PapierkramExportOrder,
} from "@haben/import";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { withActor } from "../../db/actor.ts";
import { db, schema, type Tx } from "../../db/index.ts";
import type { LexofficeImportProgress } from "../../db/schema.ts";
import { sha256Of, storeFile } from "../../storage.ts";
import { upsertExternalServiceEntry } from "../leistungen/index.ts";
import { insertArticle } from "../stammdaten/index.ts";
import { storeLegacyOrder, type LegacyOriginalFile } from "./legacy-store.ts";
import { progressMessage } from "./umzug-gemeinsam.ts";

const SOURCE = "papierkram-export" as const;
const BANK_BATCH = 500;

/** Zeiteinträge als service_entries; Kunde über Name aus dem Kontaktimport. */
export async function importTimes(
  actor: string,
  importId: string,
  times: ImportedTimeResult[],
  contactIds: Map<string, string>,
  progress: LexofficeImportProgress,
) {
  const stats = { created: 0, updated: 0, failed: 0 };
  progress.papierkramTimes = stats;
  for (const mapped of times) {
    if (!mapped.ok) {
      stats.failed += 1;
      progress.failed.push({
        lexofficeId: `time/${mapped.timeId.slice(0, 12)}`,
        number: mapped.customerId ?? "ohne Kunde",
        message: `Zeiteintrag nicht übernommen: ${mapped.reason}`,
      });
      continue;
    }
    const nameKey = mapped.time.customerId ? `name:${mapped.time.customerId.toLowerCase()}` : "";
    const contactId = nameKey ? contactIds.get(nameKey) : undefined;
    if (!contactId) {
      stats.failed += 1;
      progress.failed.push({
        lexofficeId: `time/${mapped.time.timeId.slice(0, 12)}`,
        number: mapped.time.customerId ?? "ohne Kunde",
        message: "Zeiteintrag nicht übernommen: Der Kunde ist in Haben nicht da.",
      });
      continue;
    }
    try {
      const { created } = await upsertExternalServiceEntry(actor, {
        source: SOURCE,
        externalId: mapped.time.timeId,
        contactId,
        workedOn: mapped.time.workedOn,
        minutes: mapped.time.minutes,
        description: mapped.time.description,
        hourlyRateCents: mapped.time.hourlyRateCents,
        nonBillable: mapped.time.nonBillable,
        billableMinutes: mapped.time.billableMinutes,
        project: mapped.time.project,
      });
      if (created) stats.created += 1;
      else stats.updated += 1;
    } catch (error) {
      stats.failed += 1;
      progress.failed.push({
        lexofficeId: `time/${mapped.time.timeId.slice(0, 12)}`,
        number: mapped.time.customerId ?? "ohne Kunde",
        message: `Zeiteintrag nicht übernommen: ${progressMessage(error)}`,
      });
    }
  }
  await db.update(schema.lexofficeImports).set({ progress, updatedAt: new Date() }).where(eq(schema.lexofficeImports.id, importId));
}

/** Artikel aus Waren_oder_Dienstleistungen; gleiche Nummer bzw. Bezeichnung → übersprungen. */
export async function importArticles(actor: string, importId: string, articles: PapierkramExportArticleResult[], progress: LexofficeImportProgress) {
  const stats = { imported: 0, known: 0, failed: 0 };
  progress.papierkramArticles = stats;
  for (const mapped of articles) {
    if (!mapped.ok) {
      stats.failed += 1;
      progress.failed.push({
        lexofficeId: `article/${mapped.label}`,
        number: mapped.label,
        message: `Artikel nicht übernommen: ${mapped.reason}`,
      });
      continue;
    }
    const { article } = mapped;
    try {
      const result = await withActor(actor, async (tx) => {
        const known = await sameArticle(tx, article.number, article.description);
        if (known) return "known" as const;
        await insertArticle(tx, {
          number: article.number,
          description: article.description,
          detail: article.detail,
          unit: article.unit,
          unitPrice: article.unitPrice,
          taxRate: article.taxRate,
          priceIncludesTax: article.priceIncludesTax,
          note: article.note,
        });
        return "created" as const;
      });
      if (result === "known") stats.known += 1;
      else stats.imported += 1;
    } catch (error) {
      stats.failed += 1;
      progress.failed.push({
        lexofficeId: `article/${article.number || article.description}`,
        number: article.number || article.description,
        message: `Artikel nicht übernommen: ${progressMessage(error)}`,
      });
    }
  }
  await db.update(schema.lexofficeImports).set({ progress, updatedAt: new Date() }).where(eq(schema.lexofficeImports.id, importId));
}

async function sameArticle(tx: Tx, number: string, description: string): Promise<string | null> {
  const match = number
    ? sql`lower(trim(${schema.articles.number})) = lower(${number})`
    : and(eq(schema.articles.number, ""), sql`lower(trim(${schema.articles.description})) = lower(${description})`);
  const [row] = await tx
    .select({ id: schema.articles.id })
    .from(schema.articles)
    .where(and(isNull(schema.articles.archivedAt), match))
    .orderBy(asc(schema.articles.createdAt))
    .limit(1);
  return row?.id ?? null;
}

/** Angebote und Lieferscheine als legacy_order_documents; fehlende PDFs beim zweiten Lauf nachziehen. */
export async function importOrders(
  actor: string,
  importId: string,
  orders: PapierkramExportOrder[],
  contactIds: Map<string, string>,
  progress: LexofficeImportProgress,
) {
  const stats = { imported: 0, known: 0, files: 0 };
  progress.papierkramOrders = stats;
  for (const order of orders) {
    try {
      const result = await withActor(actor, async (tx) => {
        const contactId = (order.contactNumber && contactIds.get(order.contactNumber)) || contactIds.get(`name:${order.contactName.toLowerCase()}`) || null;
        const files: LegacyOriginalFile[] = order.files.map((file) => ({
          role: file.role,
          sourceFileId: null,
          filename: file.filename,
          mimeType: "application/pdf",
          bytes: file.bytes,
        }));
        const stored = await storeLegacyOrder(
          tx,
          {
            externalId: order.externalId,
            source: SOURCE,
            importId,
            kind: order.kind,
            number: order.number,
            date: order.date,
            status: order.status,
            contactId,
            contactName: order.contactName,
            currency: "EUR",
            net: order.net,
            tax: order.tax,
            gross: order.gross,
            raw: order.raw,
          },
          files,
        );
        if (stored) return { created: true as const, files: stored.files };

        const [existing] = await tx
          .select({ id: schema.legacyOrderDocuments.id })
          .from(schema.legacyOrderDocuments)
          .where(eq(schema.legacyOrderDocuments.externalId, order.externalId));
        if (!existing) return { created: false as const, files: 0 };
        let angehaengt = 0;
        const seen = new Set<string>();
        for (const file of files) {
          const sha256 = sha256Of(file.bytes);
          if (seen.has(sha256)) continue;
          seen.add(sha256);
          await storeFile(file.bytes, tx);
          const [row] = await tx
            .insert(schema.legacyOrderFiles)
            .values({
              orderId: existing.id,
              origin: "import",
              filename: file.filename.slice(0, 200),
              mimeType: file.mimeType,
              sha256,
              size: file.bytes.byteLength,
            })
            .onConflictDoNothing({ target: [schema.legacyOrderFiles.orderId, schema.legacyOrderFiles.sha256] })
            .returning({ id: schema.legacyOrderFiles.id });
          if (row) angehaengt += 1;
        }
        return { created: false as const, files: angehaengt };
      });
      if (result.created) stats.imported += 1;
      else stats.known += 1;
      stats.files += result.files;
      progress.files += result.files;
    } catch (error) {
      progress.failed.push({
        lexofficeId: order.externalId,
        number: order.number,
        message: progressMessage(error),
      });
    }
  }
  await db.update(schema.lexofficeImports).set({ progress, updatedAt: new Date() }).where(eq(schema.lexofficeImports.id, importId));
}

/** Mahnungen als legacy_dunnings; fehlende PDFs beim zweiten Lauf nachziehen. */
export async function importDunnings(
  actor: string,
  importId: string,
  dunnings: PapierkramExportDunning[],
  contactIds: Map<string, string>,
  progress: LexofficeImportProgress,
) {
  const stats = { imported: 0, known: 0, files: 0 };
  progress.papierkramDunnings = stats;
  for (const dunning of dunnings) {
    try {
      const result = await withActor(actor, async (tx) => {
        const contactId =
          (dunning.contactNumber && contactIds.get(dunning.contactNumber)) || contactIds.get(`name:${dunning.contactName.toLowerCase()}`) || null;
        const [row] = await tx
          .insert(schema.legacyDunnings)
          .values({
            externalId: dunning.externalId,
            source: SOURCE,
            importId,
            invoiceExternalId: dunning.invoiceExternalId,
            level: dunning.level,
            number: dunning.number,
            date: dunning.date,
            dueDate: dunning.dueDate,
            sentDate: dunning.sentDate,
            status: dunning.status,
            contactId,
            contactName: dunning.contactName,
            currency: "EUR",
            total: dunning.total,
            raw: dunning.raw,
          })
          .onConflictDoNothing({ target: schema.legacyDunnings.externalId })
          .returning({ id: schema.legacyDunnings.id });
        const dunningId =
          row?.id ??
          (await tx.select({ id: schema.legacyDunnings.id }).from(schema.legacyDunnings).where(eq(schema.legacyDunnings.externalId, dunning.externalId)))[0]
            ?.id;
        if (!dunningId) return { created: false as const, files: 0 };
        let angehaengt = 0;
        const seen = new Set<string>();
        for (const file of dunning.files) {
          const sha256 = sha256Of(file.bytes);
          if (seen.has(sha256)) continue;
          seen.add(sha256);
          await storeFile(file.bytes, tx);
          const [stored] = await tx
            .insert(schema.legacyDunningFiles)
            .values({
              dunningId,
              filename: file.filename.slice(0, 200),
              mimeType: "application/pdf",
              sha256,
              size: file.bytes.byteLength,
            })
            .onConflictDoNothing({ target: [schema.legacyDunningFiles.dunningId, schema.legacyDunningFiles.sha256] })
            .returning({ id: schema.legacyDunningFiles.id });
          if (stored) angehaengt += 1;
        }
        return { created: Boolean(row), files: angehaengt };
      });
      if (result.created) stats.imported += 1;
      else stats.known += 1;
      stats.files += result.files;
      progress.files += result.files;
      if (result.created) progress.dunnings = (progress.dunnings ?? 0) + 1;
    } catch (error) {
      progress.failed.push({
        lexofficeId: dunning.externalId,
        number: dunning.number,
        message: progressMessage(error),
      });
    }
  }
  await db.update(schema.lexofficeImports).set({ progress, updatedAt: new Date() }).where(eq(schema.lexofficeImports.id, importId));
}

/**
 * Kontoumsätze nur ins Archiv (legacy_bank_transactions), nicht in den Bankabgleich — wie sevDesk.
 */
export async function importBankTransactions(actor: string, importId: string, transactions: PapierkramBankTransaction[], progress: LexofficeImportProgress) {
  if (transactions.length === 0) {
    progress.papierkramBank = { imported: 0, known: 0, accounts: 0 };
    return;
  }
  const rows = transactions.map((t) => ({
    importId,
    source: SOURCE,
    externalId: t.externalId,
    accountId: t.accountId,
    accountName: t.accountName,
    accountIban: t.accountIban,
    accountKind: t.accountKind,
    currency: t.currency,
    date: t.date,
    valueDate: t.valueDate,
    amount: t.amount,
    fee: t.fee,
    status: t.status,
    counterpartyName: t.counterpartyName,
    counterpartyIban: t.counterpartyIban,
    purpose: t.purpose,
    transferId: t.transferId,
    raw: t.raw,
  }));
  let imported = 0;
  await withActor(actor, async (tx) => {
    for (let i = 0; i < rows.length; i += BANK_BATCH) {
      const inserted = await tx
        .insert(schema.legacyBankTransactions)
        .values(rows.slice(i, i + BANK_BATCH))
        .onConflictDoNothing({ target: [schema.legacyBankTransactions.source, schema.legacyBankTransactions.externalId] })
        .returning({ id: schema.legacyBankTransactions.id });
      imported += inserted.length;
    }
  });
  progress.papierkramBank = {
    imported,
    known: rows.length - imported,
    accounts: new Set(rows.map((r) => r.accountId)).size,
  };
  await db.update(schema.lexofficeImports).set({ progress, updatedAt: new Date() }).where(eq(schema.lexofficeImports.id, importId));
}

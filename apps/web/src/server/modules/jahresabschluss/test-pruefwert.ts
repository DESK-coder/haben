import { createHash } from "node:crypto";
import type postgres from "postgres";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// Gegenrechnung zu 0501 mit festen Tagesgrenzen und den tatsächlich gespeicherten Dokumenten.
export async function pruefwertV1(sql: postgres.Sql, von: string, bis: string) {
  const docs = await sql<{ id: string; format: number; body: string }[]>`
    select e.id, s.format, d.body from journal_entries e
      join seals s on s.row_id = e.id and s.table_name = 'journal_entries'
      join seal_documents d on d.seal_id = s.id
     where e.date >= ${von} and e.date < ${bis} order by e.date, e.id`;
  const digest = sha256(docs.map((d) => `${d.id}:${d.format}:${sha256(d.body)}`).join(","));
  return { entries: docs.length, digest: `v1:${digest}` };
}

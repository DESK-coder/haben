-- Belegart einer übernommenen Ausgangsrechnung (#3744): „gutschrift“ hat der Kunde im Gutschriftverfahren ausgestellt.
-- Festgeschriebene Rechnungen, auch vorher übernommene Gutschriften, behalten NULL; ihre Siegel bleiben in ihrem Format
-- (docs/entwicklung.md, Versiegelte Tabellen ändern).
SELECT set_config('haben.actor', 'system:migration', true);
--> statement-breakpoint
SELECT haben_migration_begin();
--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "document_type" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_document_type" CHECK ("invoices"."document_type" is null or ("invoices"."document_type" = 'gutschrift' and "invoices"."kind" = 'rechnung' and "invoices"."variant" is null));
--> statement-breakpoint
-- Neue Spalte an invoices: Format 9 liest sie, mit denselben Teilen wie Format 8 (0591)
DO $$
DECLARE
  spec jsonb := '{
    "tabelle": "invoices",
    "teile": [
      {"tabelle": "invoice_lines", "fk": "invoice_id", "reihenfolge": ["id"]},
      {"tabelle": "invoice_taxes", "fk": "invoice_id", "reihenfolge": ["rate"]},
      {"tabelle": "invoice_attachments", "fk": "invoice_id", "reihenfolge": ["id"]}
    ]
  }';
BEGIN
  EXECUTE haben_seal_builder_sql('haben_doc_invoices_9', spec);
  PERFORM haben_seal_format('invoices', 'haben_doc_invoices_9', haben_seal_paths('invoices', spec));
END;
$$;
--> statement-breakpoint
SELECT haben_migration_check();
--> statement-breakpoint
SELECT set_config('haben.actor', '', true);

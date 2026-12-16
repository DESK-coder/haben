-- EU-Anzahlungen (#2862). Alte Rechnungen behalten ihr Siegel und das bisherige Meldeverfahren.
SELECT set_config('haben.actor', 'system:migration', true);
--> statement-breakpoint
SELECT haben_migration_begin();
--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "ig_advance_on_delivery" boolean;
--> statement-breakpoint
-- Wie Format 2 aus 0483, zusätzlich mit dem Kennzeichen aus der Rechnung.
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
  EXECUTE haben_seal_builder_sql('haben_doc_invoices_3', spec);
  PERFORM haben_seal_format('invoices', 'haben_doc_invoices_3', haben_seal_paths('invoices', spec));
END;
$$;
--> statement-breakpoint
SELECT haben_migration_check();

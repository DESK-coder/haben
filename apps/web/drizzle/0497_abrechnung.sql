-- documents.abrechnung (#3080). Alle Migrationen laufen in einer Transaktion, 0491 setzt den Akteur am Ende zurück:
-- ohne set_config hier stünde die neue seal_formats-Zeile ohne Akteur (NULL) im Audit-Log und gälte als Fremdeintrag.
SELECT set_config('haben.actor', 'system:migration', true);
--> statement-breakpoint
SELECT haben_migration_begin();--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "abrechnung" jsonb;--> statement-breakpoint
-- Neue Spalte an documents (#3080): Format 2 der Art documents liest sie, mit denselben Teilen wie Format 1 (0480).
-- Festgeschriebene Belege behalten NULL; ihre Siegel bleiben in Format 1 (docs/entwicklung.md, Versiegelte Tabellen ändern).
DO $$
DECLARE
  spec jsonb := jsonb_build_object('art', 'documents', 'tabelle', 'documents', 'teile', jsonb_build_array(
    jsonb_build_object('tabelle', 'document_amounts', 'fk', 'document_id', 'reihenfolge', jsonb_build_array('id')),
    jsonb_build_object('tabelle', 'document_splits', 'fk', 'document_id', 'reihenfolge', jsonb_build_array('position'))));
BEGIN
  EXECUTE haben_seal_builder_sql('haben_doc_documents_2', spec);
  PERFORM haben_seal_format('documents', 'haben_doc_documents_2', haben_seal_paths('documents', spec));
END;
$$;
--> statement-breakpoint
SELECT haben_migration_check();
--> statement-breakpoint
SELECT set_config('haben.actor', '', true);

-- Regelbesteuerung ab (#2843): App und Sperre lesen dieselben Wechsel und prüfen dieselben Zeiträume.
-- Nur anhängen, mit Audit-Trigger (GoBD, BMF-Schreiben vom 28.11.2019, Rz. 108).
-- Die strenge Sperre aus 0457 (#2799) bleibt auch beim Löschen und Neuanlegen der Firmendaten erhalten.
SELECT set_config('haben.actor', 'system:migration', true);
--> statement-breakpoint
-- Beide Grenzen einschließlich, NULL bedeutet offen. Eine Rechnung oder Voranmeldung kann in den Zeitraum
-- hineinreichen und erst danach enden. Erst der Tag nach ihrem Ende ist dann wieder frei.
DROP FUNCTION haben_regelbesteuerung_festgehalten(date, date);
--> statement-breakpoint
CREATE FUNCTION haben_regelbesteuerung_festgehalten(von date, bis date) RETURNS TABLE (datum date, art text)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT tag, grund FROM (
    SELECT max(date) AS tag, 'eine Buchung' AS grund FROM journal_entries
      WHERE (von IS NULL OR date >= von) AND (bis IS NULL OR date <= bis)
    UNION ALL
    SELECT max(greatest(issue_date, coalesce(service_to, service_date, issue_date))), 'eine festgeschriebene Rechnung'
      FROM invoices WHERE status = 'final'
        AND (von IS NULL OR greatest(issue_date, coalesce(service_to, service_date, issue_date)) >= von)
        AND (bis IS NULL OR least(issue_date, coalesce(service_from, service_date, issue_date)) <= bis)
    UNION ALL
    SELECT max(ende), 'eine gesendete Voranmeldung' FROM (
      SELECT make_date(year, CASE WHEN month > 40 THEN (month - 40) * 3 - 2 ELSE month END, 1) AS anfang,
             (make_date(year, CASE WHEN month > 40 THEN (month - 40) * 3 ELSE month END, 1)
               + interval '1 month' - interval '1 day')::date AS ende
        FROM vat_returns WHERE status = 'sent'
    ) v WHERE (von IS NULL OR ende >= von) AND (bis IS NULL OR anfang <= bis)
  ) x WHERE tag IS NOT NULL ORDER BY tag DESC LIMIT 1
$$;
--> statement-breakpoint
CREATE TRIGGER kleinunternehmer_changes_append_only BEFORE UPDATE OR DELETE ON kleinunternehmer_changes
  FOR EACH ROW EXECUTE FUNCTION haben_append_only();
--> statement-breakpoint
CREATE TRIGGER kleinunternehmer_changes_audit AFTER INSERT ON kleinunternehmer_changes
  FOR EACH ROW EXECUTE FUNCTION haben_audit();
--> statement-breakpoint
CREATE TRIGGER kleinunternehmer_changes_no_truncate BEFORE TRUNCATE ON kleinunternehmer_changes
  FOR EACH STATEMENT EXECUTE FUNCTION haben_reject_truncate();
--> statement-breakpoint
-- Liste aus 0462 mit dem Kleinunternehmer-Verlauf.
CREATE OR REPLACE FUNCTION haben_audited_append_only_tables() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['accounting_transitions',
    'amazon_settlement_reports',
    'annual_submission_figures',
    'annual_submissions',
    'app_versions',
    'archive_files',
    'audit_hash_since',
    'bank_duplicate_check',
    'bank_duplicate_decisions',
    'bank_duplicate_reviews',
    'bank_import_transactions',
    'bank_imports',
    'bank_manual_entries',
    'bank_manual_entry_references',
    'bank_neutralizations',
    'bank_opening_balances',
    'bank_transactions',
    'contact_versions',
    'datev_bookings',
    'datev_personenkonten',
    'delivery_note_cancellations',
    'delivery_notes',
    'dividends',
    'document_iban_decisions',
    'document_settlements',
    'dunnings',
    'ebay_deletion_notifications',
    'elster_messages',
    'external_import_settlements',
    'external_imports',
    'gbr_assignments',
    'import_batches',
    'import_conflicts',
    'import_movements',
    'import_resolutions',
    'import_sources',
    'inbox_messages',
    'invoice_settlements',
    'journal_umstellung',
    'kapest_submissions',
    'kleinunternehmer_changes',
    'legacy_bank_transactions',
    'legacy_dunning_files',
    'legacy_dunnings',
    'legacy_feed_entries',
    'legacy_file_states',
    'legacy_order_documents',
    'legacy_order_files',
    'legacy_order_pdf_attempts',
    'legacy_vat_report_files',
    'legacy_vat_reports',
    'legacy_voucher_payments',
    'lexoffice_voucher_files',
    'lexoffice_vouchers',
    'local_owner_recoveries',
    'lsta_submissions',
    'lstb_submissions',
    'mail_log',
    'order_confirmations',
    'password_changes',
    'postfach_documents',
    'postfach_erledigt',
    'postfach_requests',
    'reserved_ledger_accounts',
    'sepa_direct_debit_items',
    'sepa_direct_debits',
    'sepa_mandate_files',
    'sepa_mandate_revocations',
    'sepa_mandates',
    'sepa_transfer_items',
    'sepa_transfers',
    'sevdesk_accounting_type_decisions',
    'sevdesk_accounting_types',
    'sevdesk_check_account_balances',
    'sevdesk_list_snapshots',
    'sevdesk_tax_sets',
    'shareholder_resolution_files',
    'shareholder_resolutions',
    'sso_issuers',
    'sso_takeovers',
    'store_payouts',
    'store_reports',
    'sv_portal_filings',
    'token_events',
    'user_logins',
    'ustid_bestaetigungen',
    'vat_extension_submissions',
    'vat_items_since',
    'vat_return_submissions',
    'write_offs',
    'year_closings',
    'zm_filings',
    'zm_submissions']
$$;
--> statement-breakpoint
-- Dieselbe Auswahl für Migration und laufende Änderungen. Die erste fachliche Einstellung entscheidet,
-- ob die Firma die Vorgabe schon benutzt hat. Nur dafür brauchen wir noch vor der Einrichtung erfasste
-- Vorgänge. Die Kettenposition unterscheidet mehrere Schritte mit demselben Zeitstempel.
CREATE FUNCTION haben_kleinunternehmer_aenderungen(nr bigint, tag date, klein boolean, ab date, vorgabe boolean, neu_angelegt boolean)
RETURNS SETOF kleinunternehmer_changes LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  erster kleinunternehmer_changes;
  letzter kleinunternehmer_changes;
  art text := 'setting';
  benutzt boolean;
BEGIN
  SELECT * INTO letzter FROM kleinunternehmer_changes ORDER BY id DESC LIMIT 1;
  -- Eine Vorgabe vom Vortag nach einem Wechsel zählt wie eine Bestätigung weiter unten (0347, über Mitternacht).
  IF vorgabe AND (letzter.id IS NULL OR (NOT letzter.kleinunternehmer AND tag >= letzter.effective_date)) THEN RETURN; END IF;
  IF letzter.id IS NULL OR vorgabe THEN
    SELECT * INTO erster FROM kleinunternehmer_changes ORDER BY id LIMIT 1;
    benutzt := erster.source = 'used_default' OR EXISTS (
      SELECT 1 FROM audit_log a WHERE a.seq < coalesce(erster.id, nr)
        AND (a.table_name IN ('journal_entries', 'cash_entries')
             OR (a.table_name = 'invoices' AND a.new_value->>'status' = 'final')
             OR (a.table_name = 'documents' AND a.new_value->>'status' = 'gebucht')
             OR (a.table_name = 'vat_returns' AND a.new_value->>'status' = 'sent')));
    IF vorgabe THEN
      -- Eine technisch neu angelegte Firma schaltet den Kleinunternehmer ohne vorherige Nutzung nicht aus.
      -- Für die strengere Sperre ab der Neuanlage zählt der Tag trotzdem (0457).
      art := CASE WHEN benutzt THEN 'used_default' ELSE 'reset' END;
    ELSIF benutzt THEN
      SELECT seq, (at AT TIME ZONE 'Europe/Berlin')::date, false, false, 'used_default' INTO letzter
        FROM audit_log WHERE table_name = 'company' AND action = 'INSERT' AND seq < nr
          AND new_value->'kleinunternehmer' = 'false'::jsonb
        ORDER BY seq LIMIT 1;
      IF FOUND THEN RETURN NEXT letzter; END IF;
    END IF;
  END IF;
  -- Erneutes Bestätigen (auch der benutzten Vorgabe) ist kein Wechsel. Ein ausdrücklich neu angelegter
  -- Kleinunternehmer setzt wie bisher die Untergrenze für den nächsten Wechsel. Eine Bestätigung mit früherem Tag
  -- bleibt: now() ist der Beginn der Transaktion (0347), über Mitternacht steht sie nach einem Wechsel vom Folgetag
  -- in der Kette und zieht ihn wie im bisherigen Verlauf auf ihren Tag vor.
  IF letzter.kleinunternehmer = klein AND letzter.source <> 'reset'
     AND NOT (klein AND neu_angelegt)
     AND (CASE WHEN letzter.explicit_date THEN letzter.effective_date END) IS NOT DISTINCT FROM ab
     AND coalesce(ab, tag) >= letzter.effective_date THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT nr, coalesce(ab, tag), klein, ab IS NOT NULL, art;
END;
$$;
--> statement-breakpoint
-- Nur die Migration liest alte Schnappschüsse, auch vor firmendaten_gespeichert_at. Die Funktion aus
-- 0457 unterscheidet dort noch anhand von Akteur und Name.
DO $$
DECLARE
  e record;
BEGIN
  FOR e IN
    SELECT a.*, haben_kleinunternehmer_eintrag(a.action, a.actor, a.old_value, a.new_value) AS art
      FROM audit_log a WHERE a.table_name = 'company' ORDER BY a.seq
  LOOP
    IF e.art IS NOT NULL THEN
      INSERT INTO kleinunternehmer_changes
        SELECT * FROM haben_kleinunternehmer_aenderungen(e.seq, (e.at AT TIME ZONE 'Europe/Berlin')::date,
          (e.new_value->>'kleinunternehmer')::boolean, (e.new_value->>'regelbesteuerung_ab')::date,
          e.art = 'vorgabe', e.action = 'INSERT');
    END IF;
  END LOOP;
END;
$$;
--> statement-breakpoint
DROP FUNCTION haben_kleinunternehmer_eintrag(text, text, jsonb, jsonb);
--> statement-breakpoint
-- https://www.postgresql.org/docs/19/sql-createtrigger.html (Reihenfolge gleichartiger Trigger)
-- https://www.postgresql.org/docs/19/sql-createfunction.html (Writing SECURITY DEFINER Functions Safely)
-- company_audit läuft alphabetisch zuerst und hält die Kettensperre. Die letzte Position gehört deshalb dieser
-- Speicherung, auch wenn sie in derselben Transaktion schon die zweite ist. Der Kopf wird erst beim Commit gesetzt.
CREATE FUNCTION haben_kleinunternehmer_wechsel() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.kleinunternehmer = OLD.kleinunternehmer
     AND NEW.regelbesteuerung_ab IS NOT DISTINCT FROM OLD.regelbesteuerung_ab
     AND (NEW.firmendaten_gespeichert_at IS NULL OR NEW.firmendaten_gespeichert_at IS NOT DISTINCT FROM OLD.firmendaten_gespeichert_at) THEN
    RETURN NULL;
  END IF;
  INSERT INTO kleinunternehmer_changes
    SELECT * FROM haben_kleinunternehmer_aenderungen((SELECT max(seq) FROM audit_log), (now() AT TIME ZONE 'Europe/Berlin')::date,
      NEW.kleinunternehmer, NEW.regelbesteuerung_ab,
      TG_OP = 'INSERT' AND NOT NEW.kleinunternehmer AND NEW.firmendaten_gespeichert_at IS NULL, TG_OP = 'INSERT');
  RETURN NULL;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION haben_kleinunternehmer_wechsel() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER company_kleinunternehmer AFTER INSERT OR UPDATE ON company
  FOR EACH ROW EXECUTE FUNCTION haben_kleinunternehmer_wechsel();
--> statement-breakpoint
-- Neben den getrennten Rollen auch eine Sperre gegen versehentliche direkte Einträge mit der Eigentümeranmeldung.
CREATE FUNCTION haben_kleinunternehmer_nur_firmendaten() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Der Kleinunternehmer-Verlauf wird nur über die Firmendaten fortgeschrieben' USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER kleinunternehmer_changes_insert BEFORE INSERT ON kleinunternehmer_changes
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION haben_kleinunternehmer_nur_firmendaten();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION haben_check_company_settings() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  this_year integer;
  heute date := (now() AT TIME ZONE 'Europe/Berlin')::date;
  letzter kleinunternehmer_changes;
  wechsel date;
  von date;
BEGIN
  IF NOT NEW.kleinunternehmer AND NEW.regelbesteuerung_ab IS DISTINCT FROM OLD.regelbesteuerung_ab THEN
    PERFORM haben_lock_audit_chain();
    IF NEW.regelbesteuerung_ab > heute THEN
      RAISE EXCEPTION 'Regelbesteuerung ab: Der Tag % liegt in der Zukunft.', NEW.regelbesteuerung_ab
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT isfinite(NEW.regelbesteuerung_ab) OR NEW.regelbesteuerung_ab < '0001-01-01' THEN
      RAISE EXCEPTION 'Regelbesteuerung ab: Der Tag % ist ungültig.', NEW.regelbesteuerung_ab
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.regelbesteuerung_ab IS NULL THEN
      RAISE EXCEPTION 'Regelbesteuerung ab: Ein angegebener Tag (%) lässt sich nicht entfernen, nur verschieben.', OLD.regelbesteuerung_ab
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO letzter FROM kleinunternehmer_changes WHERE kleinunternehmer ORDER BY id DESC LIMIT 1;
    IF NEW.regelbesteuerung_ab <= letzter.effective_date
       AND EXISTS (SELECT 1 FROM kleinunternehmer_changes WHERE id < letzter.id AND NOT kleinunternehmer AND source <> 'reset') THEN
      RAISE EXCEPTION 'Regelbesteuerung ab: Der % liegt nicht nach dem letzten Wechsel zum Kleinunternehmer am %.', NEW.regelbesteuerung_ab, letzter.effective_date
        USING ERRCODE = 'check_violation';
    END IF;
    -- Ohne den bisherigen Tag (auch nach Löschen und Neuanlegen) gilt vorsichtshalber der früheste
    -- gespeicherte Wechsel zur Regelbesteuerung seit dem letzten Einschalten, einschließlich Berichtigungen.
    IF NOT OLD.kleinunternehmer THEN
      wechsel := coalesce(OLD.regelbesteuerung_ab, (
        SELECT min(effective_date) FROM kleinunternehmer_changes WHERE id > letzter.id AND NOT kleinunternehmer));
    END IF;
    von := least(NEW.regelbesteuerung_ab, wechsel);
    IF EXISTS (SELECT FROM haben_regelbesteuerung_festgehalten(von, NULL)) THEN
      RAISE EXCEPTION 'Regelbesteuerung ab: Ab dem % ist unter dem bisherigen Stand schon gebucht, eine Rechnung festgeschrieben oder eine Voranmeldung gesendet.', von
        USING ERRCODE = 'check_violation';
    END IF;
    -- Nie Kleinunternehmer oder am selben Tag wieder ausgeschaltet: Der Tag änderte auch die Zeit davor.
    IF (letzter.id IS NULL OR wechsel <= letzter.effective_date) AND OLD.regelbesteuerung_ab IS NULL
       AND EXISTS (SELECT FROM haben_regelbesteuerung_festgehalten(NULL, NEW.regelbesteuerung_ab - 1)) THEN
      RAISE EXCEPTION 'Regelbesteuerung ab: Vor dem % galt bisher die Regelbesteuerung, und darunter ist schon gebucht, eine Rechnung festgeschrieben oder eine Voranmeldung gesendet.', NEW.regelbesteuerung_ab
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.kontenrahmen IS NOT DISTINCT FROM OLD.kontenrahmen
     AND NEW.versteuerung IS NOT DISTINCT FROM OLD.versteuerung
     AND NOT (NEW.kleinunternehmer AND NOT OLD.kleinunternehmer) THEN
    RETURN NEW;
  END IF;
  PERFORM haben_lock_audit_chain();
  this_year := extract(year FROM heute)::integer;
  IF EXISTS (SELECT 1 FROM journal_entries WHERE date >= make_date(this_year, 1, 1)) THEN
    RAISE EXCEPTION 'Im Jahr % gibt es schon Buchungen. Kontenrahmen, Versteuerung und Kleinunternehmer lassen sich nur zum Jahreswechsel umstellen, bevor im neuen Jahr gebucht wird.', this_year
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
SELECT set_config('haben.actor', '', true);

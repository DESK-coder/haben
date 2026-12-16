-- #2842: Nur vollständige Stornopaare ab dem Wechseltag ausnehmen. Die Prüfung der Zeit davor
-- (bisher immer Regelbesteuerung) und gesendete Voranmeldungen bleiben unverändert.
-- Original und Storno bleiben verknüpft und unverändert im Journal
-- (§ 146 Abs. 4 AO, GoBD vom 28.11.2019, Rz. 64, 93 und 108).
CREATE OR REPLACE FUNCTION haben_regelbesteuerung_festgehalten(von date, bis date) RETURNS TABLE (datum date, art text)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH rechnungen AS (
    SELECT id, kind, corrects_id, net, tax, gross,
           least(issue_date, coalesce(service_from, service_date, issue_date)) AS anfang,
           greatest(issue_date, coalesce(service_to, service_date, issue_date)) AS ende
      FROM invoices WHERE status = 'final'
  ), rechnungspaare AS (
    SELECT r.id AS original, s.id AS storno
      FROM rechnungen r JOIN rechnungen s ON s.corrects_id = r.id
      WHERE r.kind <> 'storno' AND s.kind = 'storno'
        AND r.anfang >= von AND s.anfang >= von
        AND (bis IS NULL OR (r.ende <= bis AND s.ende <= bis))
        AND (s.net, s.tax, s.gross) = (-r.net, -r.tax, -r.gross)
  ), stornierte_rechnungen AS (
    SELECT original AS id FROM rechnungspaare UNION ALL SELECT storno FROM rechnungspaare
  ), buchungspaare AS (
    -- Eine Gegenbuchung verweist direkt auf das Original. Ein Storno der Gegenbuchung
    -- oder mehrere Verweise auf dasselbe Original ergeben kein eindeutiges Paar.
    SELECT ARRAY[b.id, g.id] AS ids
      FROM journal_entries b JOIN journal_entries g ON g.reverses_id = b.id
      WHERE b.reverses_id IS NULL AND b.date >= von AND g.date >= von
        AND (bis IS NULL OR (b.date <= bis AND g.date <= bis))
        AND b.locked_at IS NOT NULL AND g.locked_at IS NOT NULL
        AND NOT EXISTS (SELECT FROM journal_entries z WHERE z.reverses_id = b.id AND z.id <> g.id)
        AND NOT EXISTS (SELECT FROM journal_entries z WHERE z.reverses_id = g.id)
    UNION ALL
    -- Rechnung und Storno buchen jeweils unter ihrer eigenen ID, ohne reverses_id.
    SELECT array_agg(b.id)
      FROM rechnungspaare p JOIN journal_entries b ON b.source_type = 'invoice' AND b.source_id IN (p.original, p.storno)
      GROUP BY p.original
      HAVING min(b.date) >= von AND (bis IS NULL OR max(b.date) <= bis) AND bool_and(b.locked_at IS NOT NULL)
  ), ausgeglichen AS (
    -- Ein Verweis allein beweist an der App vorbei noch keine Gegenbuchung.
    SELECT unnest(p.ids) AS id FROM buchungspaare p
      WHERE NOT EXISTS (
        SELECT FROM journal_entries b JOIN journal_lines l ON l.entry_id = b.id
          WHERE b.id = ANY(p.ids)
          GROUP BY b.kontenrahmen, l.account, l.tax_code
          HAVING sum(l.debit) <> sum(l.credit) OR sum(l.basis) <> 0
      )
  )
  SELECT tag, grund FROM (
    SELECT max(b.date) AS tag, 'eine Buchung' AS grund FROM journal_entries b
      WHERE (von IS NULL OR b.date >= von) AND (bis IS NULL OR b.date <= bis)
        AND NOT EXISTS (SELECT FROM ausgeglichen a WHERE a.id = b.id)
    UNION ALL
    SELECT max(r.ende), 'eine festgeschriebene Rechnung' FROM rechnungen r
      WHERE (von IS NULL OR r.ende >= von) AND (bis IS NULL OR r.anfang <= bis)
        AND NOT EXISTS (SELECT FROM stornierte_rechnungen s WHERE s.id = r.id)
    UNION ALL
    SELECT max(ende), 'eine gesendete Voranmeldung' FROM (
      SELECT make_date(year, CASE WHEN month > 40 THEN (month - 40) * 3 - 2 ELSE month END, 1) AS anfang,
             (make_date(year, CASE WHEN month > 40 THEN (month - 40) * 3 ELSE month END, 1)
               + interval '1 month' - interval '1 day')::date AS ende
        FROM vat_returns WHERE status = 'sent'
    ) v WHERE (von IS NULL OR ende >= von) AND (bis IS NULL OR anfang <= bis)
  ) x WHERE tag IS NOT NULL ORDER BY tag DESC LIMIT 1
$$;

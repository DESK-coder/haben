-- #2135: Die Prüfung aus 0358 läuft auch nach einem unlesbaren INSERT-Eintrag weiter.
-- Schon jsonb_populate_record_valid kann abbrechen, etwa bei zu vielen Dimensionen eines Arrays.
-- Nur die Umwandlung des einzelnen Eintrags abfangen. SQL NULL unterscheidet den Fehler selbst von
-- einem lesbaren Datensatz, in dem alle Spalten NULL sind.
CREATE FUNCTION haben_audit_zeile(basis anyelement, wert jsonb) RETURNS anyelement
LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN jsonb_populate_record(basis, wert);
EXCEPTION WHEN data_exception OR program_limit_exceeded THEN
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION haben_append_only_problems(max_rows integer DEFAULT 100)
RETURNS TABLE (art text, tabelle text, zeile text, seq bigint, befund text)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  tbl text;
  pk_match text;
  pk_key text;
  pk_json text;
  abgleich text;
  zeile_t text;
  zeile_l text;
  abweichung text;
  weggelassen text[];
  stichtag bigint;
  fensterende bigint;
BEGIN
  -- Stichtag der Hashes (#2038): belegt nur durch genau einen Eintrag im Audit-Log, den der Migration, der ihn nennt und
  -- nach ihm liegt. Ein vor dem Update angehängter Eintrag für audit_hash_since, ein später angehängter oder eine still
  -- entfernte Zeile bleibt so sichtbar, auch wenn danach jemand den Stichtag absenkt. Dieser Eintrag schließt das Fenster
  -- des Nachtrags; ist der Stichtag nicht belegt, bleibt das Fenster leer.
  IF to_regclass('audit_hash_since') IS NOT NULL THEN
    EXECUTE 'SELECT seq FROM audit_hash_since WHERE id = 1' INTO stichtag;
    SELECT CASE WHEN count(*) = 1 AND bool_and(a.action = 'INSERT' AND a.seq > stichtag AND a.new_value ->> 'seq' = stichtag::text)
                THEN max(a.seq) END
      INTO fensterende
      FROM audit_log a WHERE a.table_name = 'audit_hash_since';
    IF fensterende IS NULL THEN
      RETURN QUERY SELECT 'siegel'::text, 'audit_hash_since'::text, '1'::text, NULL::bigint,
        'Stichtag der Hashes von PDF und XML nicht belegt'::text;
    END IF;
  END IF;
  -- Nur anhängbare Tabellen ohne Siegel (#861): Jede Zeile steht so im Audit-Log, wie sie in der Tabelle steht. Ihr
  -- Audit-Trigger schreibt beim Einfügen den ganzen Wert, und ändern oder löschen lässt haben_append_only sie nur mit
  -- abgeschalteten Triggern; das hinterlässt keinen Eintrag. Maßgeblich ist der erste INSERT-Eintrag je Primärschlüssel:
  -- Einen weiteren Eintrag, etwa ein DELETE oder ein INSERT mit dem geänderten Wert, kann jeder mit eingeschalteten
  -- Triggern anhängen, ohne die Kette zu brechen.
  -- jsonb_populate_record wandelt den Wert in den Zeilentyp, damit etwa Zeitpunkte unabhängig von der Zeitzone der
  -- schreibenden Sitzung verglichen werden. Spalten, die eine spätere Migration ergänzt hat, fehlen in älteren Einträgen
  -- und bleiben dort ungeprüft. Die Spalten, die haben_audit weglässt (PDF, XML), vergleicht er über ihren SHA-256 (0356).
  FOREACH tbl IN ARRAY haben_audited_append_only_tables() LOOP
    IF to_regclass(tbl) IS NULL THEN
      RETURN QUERY SELECT 'siegel'::text, tbl, NULL::text, NULL::bigint, 'Tabelle fehlt'::text;
      CONTINUE;
    END IF;
    SELECT string_agg(format('(l.p).%1$I = t.%1$I', a.attname), ' AND ' ORDER BY k.nr),
           string_agg(format('(e.p).%I', a.attname), ', ' ORDER BY k.nr),
           string_agg(format('%1$L, v -> %1$L', a.attname), ', ' ORDER BY k.nr),
           format('concat_ws(%L, %s)', ':', string_agg(format('t.%I', a.attname), ', ' ORDER BY k.nr)),
           format('concat_ws(%L, %s)', ':', string_agg(format('(l.p).%I', a.attname), ', ' ORDER BY k.nr))
      INTO pk_match, pk_key, pk_json, zeile_t, zeile_l
      FROM pg_index i
     CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, nr)
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
     WHERE i.indrelid = to_regclass(tbl) AND i.indisprimary;
    IF pk_match IS NULL THEN
      RETURN QUERY SELECT 'siegel'::text, tbl, NULL::text, NULL::bigint, 'Ohne Primärschlüssel kein Abgleich mit dem Audit-Log'::text;
      CONTINUE;
    END IF;
    SELECT coalesce(string_agg(format('(l.v ? %1$L AND (l.p).%1$I IS DISTINCT FROM t.%1$I)', a.attname), ' OR ' ORDER BY a.attnum), 'false')
      INTO abweichung
      FROM pg_attribute a
     WHERE a.attrelid = to_regclass(tbl) AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname <> ALL (haben_audit_omitted_columns());
    SELECT array_agg(a.attname::text ORDER BY a.attname)
      INTO weggelassen
      FROM pg_attribute a
     WHERE a.attrelid = to_regclass(tbl) AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname = ANY (haben_audit_omitted_columns());
    BEGIN
      -- Der Abgleich der Zeilen und ihrer Hashes nutzt dieselbe Umwandlung.
      -- Ist allein der Schlüssel lesbar, behält der Eintrag seinen Platz in der Reihenfolge. Sonst könnte
      -- ein später angehängter INSERT für dieselbe Zeile an die Stelle des ersten treten.
      abgleich := format($q$
        WITH eingabe AS MATERIALIZED (
          SELECT a.seq, a.new_value AS v, haben_audit_zeile(NULL::%1$I, a.new_value) AS datensatz
            FROM audit_log a
           WHERE a.table_name = %1$L AND a.action = 'INSERT'
        ), e AS (
          SELECT seq, v, datensatz IS DISTINCT FROM NULL AS lesbar,
                 coalesce(datensatz, haben_audit_zeile(NULL::%1$I, jsonb_build_object(%7$s))) AS p
            FROM eingabe
        ), l AS (
          SELECT DISTINCT ON (%3$s) e.* FROM e ORDER BY %3$s, e.seq
        ), befunde AS (
          SELECT NULL::text AS zeile, e.seq, 'Eintrag im Audit-Log nicht lesbar'::text AS befund
            FROM e WHERE NOT e.lesbar
          UNION ALL
          SELECT CASE WHEN t._haben_da THEN %4$s ELSE %5$s END, l.seq,
                 CASE
                   WHEN t._haben_da IS NULL THEN 'Zeile fehlt, steht aber im Audit-Log'
                   WHEN l.seq IS NULL THEN 'Zeile steht nicht im Audit-Log'
                   ELSE 'Zeile weicht vom Audit-Log ab'
                 END
            FROM l
            FULL JOIN (SELECT true AS _haben_da, * FROM %1$I) t ON %2$s
           WHERE l.seq IS NULL OR (l.lesbar AND (t._haben_da IS NULL OR (%6$s)))
      $q$, tbl, pk_match, pk_key, zeile_t, zeile_l, abweichung, pk_json);
      -- PDF und XML (#2038): maßgeblich ist je Zeile ein Eintrag, den niemand anhängen kann. Bei Zeilen von vor 0356 der
      -- Nachtrag der Migration, also ein INSERT-Eintrag zwischen dem Stichtag und dem Eintrag für audit_hash_since; dort hielt
      -- die Migration die Kettensperre. Sonst der erste INSERT-Eintrag der Zeile, wenn er nach dem Stichtag liegt: der des
      -- Triggers. Jeder spätere Eintrag lässt sich mit eingeschalteten Triggern anhängen und zählt nicht, auch nicht für eine
      -- Zeile, die beim Update fehlte. Der maßgebliche Eintrag nennt jede weggelassene Spalte der Tabelle, auch mit null;
      -- fehlt eine oder gibt es ihn nicht, ist das „Zeile ohne Hash“. Kommt später eine weggelassene Spalte dazu, braucht
      -- ihre Migration einen Nachtrag wie 0356. Zeilen ganz ohne Eintrag meldet schon der Abgleich oben.
      -- Bei jsonb vergleicht er auch den JSON-Typ (0358), wenn der maßgebliche Eintrag ihn unter omitted_jsonb_type nennt;
      -- Einträge von vor 0358 tragen ihn nicht.
      IF weggelassen IS NOT NULL THEN
        abgleich := abgleich || format($q$
          UNION ALL
          (WITH n AS (
            SELECT e.seq, e.p, e.lesbar, e.v -> 'omitted_sha256' AS h, e.v -> 'omitted_jsonb_type' AS ty,
                   row_number() OVER (PARTITION BY %3$s ORDER BY e.seq) = 1 AS erster FROM e
          ), l AS (
            SELECT DISTINCT ON (%5$s) n.seq, n.h, n.ty, n.p,
                   coalesce(n.seq > $2 AND (n.erster OR n.seq < $3), false) AS gilt, n.lesbar
              FROM n
             ORDER BY %5$s, 5 DESC, n.seq
          ), t AS (
            SELECT z.*, haben_audit_omitted_sha256(z) AS _haben_ist FROM %1$I z
          ), v AS (
            SELECT %4$s AS zeile, l.seq,
                   l.gilt AND coalesce(jsonb_typeof(l.h) = 'object' AND l.h ?& $4, false) AS belegt,
                   (SELECT string_agg(s, ', ' ORDER BY s) FROM unnest($4::text[]) s
                     WHERE l.h -> s IS DISTINCT FROM t._haben_ist -> 'omitted_sha256' -> s
                        OR coalesce(l.ty ? s AND l.ty -> s IS DISTINCT FROM t._haben_ist -> 'omitted_jsonb_type' -> s, false)) AS abweichend
              FROM l
              JOIN t ON %2$s
             WHERE l.lesbar
          )
          SELECT v.zeile, CASE WHEN v.belegt THEN v.seq END,
                 CASE WHEN v.belegt THEN format('Spalte %%s weicht vom Audit-Log ab', v.abweichend)
                      ELSE 'Zeile ohne Hash von PDF und XML im Audit-Log' END
            FROM v
           WHERE NOT v.belegt OR v.abweichend IS NOT NULL)
        $q$, tbl, pk_match, pk_key, zeile_t, replace(pk_key, '(e.p)', '(n.p)'));
      END IF;
      -- Die Grenze gilt je Tabelle. Auch viele unlesbare Einträge dürfen keinen Zeilen- oder Hashbefund verdrängen.
      RETURN QUERY EXECUTE abgleich || $q$
        )
        SELECT 'siegel'::text, $5, b.zeile, b.seq, b.befund FROM befunde b
         ORDER BY b.zeile IS NULL, b.seq NULLS LAST, b.zeile, b.befund
         LIMIT $1
      $q$ USING max_rows, coalesce(stichtag, 0), fensterende, weggelassen, tbl;
    EXCEPTION WHEN OTHERS THEN
      -- Andere Fehler der Tabelle dürfen die Prüfung der übrigen Tabellen nicht abbrechen.
      RETURN QUERY SELECT 'siegel'::text, tbl, NULL::text, NULL::bigint,
        format('Abgleich mit dem Audit-Log nicht möglich: %s', SQLERRM);
    END;
  END LOOP;
END;
$$;

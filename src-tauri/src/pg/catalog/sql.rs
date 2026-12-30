// Keep the result columns aligned with src/main/pg-objects.ts and src/main/postgres.ts.

pub(super) const SCHEMAS: &str = r#"
SELECT n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner
       FROM pg_namespace n WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND left(n.nspname, 3) <> 'pg_'
  AND has_schema_privilege(n.oid, 'USAGE') ORDER BY n.nspname"#;

pub(super) const OBJECTS: &str = r#"
SELECT * FROM (
 SELECT n.nspname AS schema, c.relname AS name, '' AS identity, CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
  WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' ELSE 'index' END AS kind,
        pg_get_userbyid(c.relowner) AS owner, obj_description(c.oid, 'pg_class') AS comment
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r','p','v','m','S','i','I') AND n.nspname NOT IN ('pg_catalog','information_schema') AND left(n.nspname, 3) <> 'pg_'
  AND has_schema_privilege(n.oid, 'USAGE')
    AND ($1::text IS NULL OR n.nspname = $1)
 UNION ALL
 SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), 'function',
        pg_get_userbyid(p.proowner), obj_description(p.oid, 'pg_proc')
   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE p.prokind <> 'a' AND n.nspname NOT IN ('pg_catalog','information_schema') AND left(n.nspname, 3) <> 'pg_'
  AND has_schema_privilege(n.oid, 'USAGE') AND ($1::text IS NULL OR n.nspname = $1)) AS objects
      WHERE ($2::text IS NULL OR kind = $2)
        AND ($3::text IS NULL OR strpos(lower(name), lower($3)) > 0
          OR strpos(lower(coalesce(comment, '')), lower($3)) > 0)
      ORDER BY schema, kind, name, identity"#;

pub(super) const OID: &str = r#"
SELECT c.oid, 'pg_class'::regclass::oid AS class
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','v','m','S','i','I') AND CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
  WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' ELSE 'index' END = $3
 UNION ALL
 SELECT p.oid, 'pg_proc'::regclass::oid
   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE $3 = 'function' AND n.nspname = $1 AND p.proname = $2 AND p.prokind <> 'a'
    AND pg_get_function_identity_arguments(p.oid) = $4"#;

pub(super) const DEPENDENCIES: &str = r#"
WITH edges AS (
   SELECT classid AS source_class, objid AS source, refclassid AS target_class, refobjid AS target
     FROM pg_depend WHERE deptype = 'n'
      AND ((classid = $1 AND objid = $2) OR (refclassid = $1 AND refobjid = $2))
   UNION ALL
   SELECT 'pg_class'::regclass, r.ev_class, d.refclassid, d.refobjid
     FROM pg_depend d JOIN pg_rewrite r ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
    WHERE d.deptype = 'n' AND ((d.refclassid = $1 AND d.refobjid = $2)
      OR ($1 = 'pg_class'::regclass AND r.ev_class = $2))
   UNION ALL
   SELECT 'pg_class'::regclass, conrelid, 'pg_class'::regclass, confrelid
     FROM pg_constraint WHERE contype = 'f' AND $1 = 'pg_class'::regclass AND (conrelid = $2 OR confrelid = $2)
 ), neighbors AS (
   SELECT target_class AS class, target AS oid, 'uses' AS direction FROM edges WHERE source_class = $1 AND source = $2
   UNION
   SELECT source_class, source, 'usedBy' FROM edges WHERE target_class = $1 AND target = $2
 ), labels AS (
   SELECT b.direction, n.nspname AS schema, c.relname AS name, CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
  WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' ELSE 'index' END AS kind, '' AS identity
     FROM neighbors b JOIN pg_class c ON b.class = 'pg_class'::regclass AND c.oid = b.oid
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','S','i','I') AND n.nspname NOT IN ('pg_catalog','information_schema') AND left(n.nspname, 3) <> 'pg_'
  AND has_schema_privilege(n.oid, 'USAGE')
   UNION
   SELECT b.direction, n.nspname, p.proname, 'function', pg_get_function_identity_arguments(p.oid)
     FROM neighbors b JOIN pg_proc p ON b.class = 'pg_proc'::regclass AND p.oid = b.oid
     JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prokind <> 'a' AND n.nspname NOT IN ('pg_catalog','information_schema') AND left(n.nspname, 3) <> 'pg_'
  AND has_schema_privilege(n.oid, 'USAGE')
 )
 SELECT * FROM labels WHERE NOT (schema = $3 AND name = $4 AND kind = $5 AND identity = $6)
 ORDER BY direction, schema, kind, name, identity"#;

pub(super) const COLUMNS: &str = r#"
SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS "notNull",
            pg_get_expr(d.adbin, d.adrelid) AS "defaultValue", col_description(a.attrelid, a.attnum) AS comment,
            a.attidentity AS identity, a.attgenerated AS generated,
            EXISTS (SELECT 1 FROM pg_constraint pk WHERE pk.conrelid = a.attrelid AND pk.contype = 'p'
              AND a.attnum = ANY(pk.conkey)) AS "primaryKey",
            (SELECT array_position(pk.conkey, a.attnum)
               FROM pg_constraint pk
              WHERE pk.conrelid = a.attrelid AND pk.contype = 'p'
              LIMIT 1) AS "primaryKeyPosition"
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum"#;

pub(super) const INDEXES: &str = r#"
SELECT c.relname AS name, c.oid::text AS oid, pg_get_indexdef(i.indexrelid) AS definition,
            am.amname AS method, i.indisunique AS "unique", i.indisprimary AS "primary",
            i.indisvalid AS valid, pg_get_userbyid(c.relowner) AS owner, t.spcname AS tablespace,
            obj_description(c.oid, 'pg_class') AS comment,
            ARRAY(SELECT pg_get_indexdef(i.indexrelid, pos, true)
                    FROM generate_series(1, i.indnkeyatts) AS pos ORDER BY pos) AS fields
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
       LEFT JOIN pg_tablespace t ON t.oid = c.reltablespace
       WHERE i.indrelid = $1 ORDER BY c.relname"#;

pub(super) const CONSTRAINTS: &str = r#"
SELECT c.conname AS name, c.contype AS type, c.oid::text AS oid,
            pg_get_constraintdef(c.oid, true) AS definition,
            obj_description(c.oid, 'pg_constraint') AS comment,
            ARRAY(
              SELECT a.attname
                FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
               ORDER BY k.ord
            ) AS columns,
            rn.nspname AS "referenceSchema",
            rc.relname AS "referenceTable",
            CASE WHEN c.contype = 'f' THEN ARRAY(
              SELECT ra.attname
                FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.attnum
               ORDER BY k.ord
            ) ELSE NULL END AS "referenceColumns",
            c.confdeltype AS "onDeleteCode",
            c.confupdtype AS "onUpdateCode"
       FROM pg_constraint c
       LEFT JOIN pg_class rc ON rc.oid = c.confrelid
       LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE c.conrelid = $1
      ORDER BY c.conname"#;

pub(super) const RULES: &str = r#"
SELECT rulename AS name, oid::text AS oid, pg_get_ruledef(oid, true) AS definition
       FROM pg_rewrite WHERE ev_class = $1 AND rulename <> '_RETURN' ORDER BY rulename"#;

pub(super) const TRIGGERS: &str = r#"
SELECT tgname AS name, oid::text AS oid, pg_get_triggerdef(oid, true) AS definition, tgenabled AS mode
       FROM pg_trigger WHERE tgrelid = $1 AND NOT tgisinternal ORDER BY tgname"#;

pub(super) const RELATION: &str = r#"
SELECT c.oid, c.relkind AS kind,
            CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, true)
                 WHEN c.relkind IN ('i','I') THEN pg_get_indexdef(c.oid) END AS definition,
            pg_get_partkeydef(c.oid) AS "partitionKey",
            pg_get_expr(c.relpartbound, c.oid, true) AS "partitionBound",
            pn.nspname AS "parentSchema", p.relname AS "parentName"
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_inherits h ON h.inhrelid = c.oid AND c.relispartition
       LEFT JOIN pg_class p ON p.oid = h.inhparent
       LEFT JOIN pg_namespace pn ON pn.oid = p.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2"#;

pub(super) const SEQUENCE: &str = r#"
SELECT format_type(seqtypid, NULL) AS type, seqstart AS start, seqincrement AS increment,
              seqmin AS min, seqmax AS max, seqcache AS cache, seqcycle AS cycle
         FROM pg_sequence WHERE seqrelid = $1"#;

pub(super) const BUILTINS: &str = r#"
SELECT 'pg_catalog' AS schema, p.proname AS name, pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity, 'function' AS kind
           FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'pg_catalog' AND p.prokind IN ('f', 'a', 'w')
             AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')
           ORDER BY p.proname, p.oid"#;

pub(super) const COMPLETION_COLUMNS: &str = r#"
SELECT n.nspname AS schema, c.relname AS relation, a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type
           FROM pg_catalog.jsonb_to_recordset($1::text::jsonb) AS requested(schema text, name text)
           JOIN pg_catalog.pg_namespace n ON n.nspname = requested.schema
           JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = requested.name
           JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
           WHERE c.relkind IN ('r','p','v','m') AND a.attnum > 0 AND NOT a.attisdropped
             AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
           ORDER BY n.nspname, c.relname, a.attnum"#;

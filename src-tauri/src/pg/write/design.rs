use super::{db_error, json, list, name, quote, Client, Control, Result, Table, Value};
use regex::Regex;
use std::{collections::HashSet, sync::LazyLock};

// Keep this grammar aligned with the existing renderer/pg-objects.ts designer.
static SUPPORTED_TYPES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^(?:smallint|integer|bigint|smallserial|serial|bigserial|decimal|numeric|real|double precision|",
        r"boolean|text|char|character|varchar|character varying|bytea|date|time|timestamp|timestamptz|timetz|",
        r"interval|uuid|json|jsonb|inet|cidr|macaddr|xml)(?:\([0-9]{1,4}(?:,\s*-?[0-9]{1,4})?\))?",
        r"(?: (?:with|without) time zone)?(?:\[\])*$"
    )).expect("constant PostgreSQL column type grammar")
});

fn sql_type(op: &Value) -> Result<&str> {
    op["type"]
        .as_str()
        .map(str::trim)
        .filter(|kind| kind.len() <= 100 && SUPPORTED_TYPES.is_match(kind))
        .ok_or_else(|| "请选择受支持的 PostgreSQL 类型。".to_owned())
}

fn flag(op: &Value, key: &str) -> Result<bool> {
    match op.get(key) {
        None => Ok(false),
        Some(Value::Bool(value)) => Ok(*value),
        _ => Err(format!("无效的布尔参数：{key}")),
    }
}

fn literal(value: &str) -> String {
    format!("E'{}'", value.replace('\\', "\\\\").replace('\'', "''"))
}

fn text<'a>(op: &'a Value, key: &str, cap: usize) -> Result<Option<&'a str>> {
    match op.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if !s.contains('\0') && s.encode_utf16().count() <= cap => {
            Ok(Some(s))
        }
        _ => Err(format!("无效的表结构文本：{key}")),
    }
}

fn expression(value: &Value) -> Result<&str> {
    let sql = value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 4096 && !s.contains('\0'))
        .ok_or("无效的 SQL 表达式。")?;
    let mut quoted = false;
    for ch in sql.chars() {
        match ch {
            '\'' => quoted = !quoted,
            ';' if !quoted => return Err("表达式不能包含分号或空字符。".into()),
            _ => {}
        }
    }
    Ok(sql)
}

fn default_value(op: &Value) -> Result<Option<String>> {
    let value = text(op, "defaultValue", 65536)?;
    if !op["defaultExpression"].is_null() {
        Ok(Some(expression(&op["defaultExpression"])?.to_owned()))
    } else {
        Ok(value.map(literal))
    }
}

fn identity(op: &Value) -> Result<Option<&'static str>> {
    match &op["identity"] {
        Value::Null => Ok(None),
        value if value == "always" => Ok(Some("ALWAYS")),
        value if value == "by_default" => Ok(Some("BY DEFAULT")),
        _ => Err("无效的标识列模式。".into()),
    }
}

fn column(op: &Value) -> Result<String> {
    let mut sql = format!("{} {}", quote(name(op, "name")?), sql_type(op)?);
    let default = default_value(op)?;
    if let Some(mode) = identity(op)? {
        sql.push_str(&format!(" GENERATED {mode} AS IDENTITY"));
    } else if let Some(value) = default {
        sql.push_str(&format!(" DEFAULT {value}"));
    }
    if flag(op, "notNull")? {
        sql.push_str(" NOT NULL");
    }
    Ok(sql)
}

fn columns(op: &Value, key: &str) -> Result<String> {
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for entry in list(op, key, 32)? {
        let col = entry
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 63 && !s.contains('\0'))
            .ok_or("无效的列名。")?;
        if !seen.insert(col) {
            return Err("同一个列只能选择一次。".into());
        }
        names.push(quote(col));
    }
    Ok(names.join(", "))
}

fn foreign_key(op: &Value) -> Result<String> {
    if list(op, "columns", 32)?.len() != list(op, "referenceColumns", 32)?.len() {
        return Err("外键列和引用列数量必须一致。".into());
    }
    let mut sql = format!(
        "FOREIGN KEY ({}) REFERENCES {}.{} ({})",
        columns(op, "columns")?,
        quote(name(op, "referenceSchema")?),
        quote(name(op, "referenceTable")?),
        columns(op, "referenceColumns")?
    );
    for (key, event) in [("onUpdate", "UPDATE"), ("onDelete", "DELETE")] {
        if let Some(action) = op.get(key) {
            let action = action
                .as_str()
                .filter(|s| {
                    matches!(
                        *s,
                        "NO ACTION" | "RESTRICT" | "CASCADE" | "SET NULL" | "SET DEFAULT"
                    )
                })
                .ok_or("无效的外键操作。")?;
            sql.push_str(&format!(" ON {event} {action}"));
        }
    }
    Ok(sql)
}

fn alter_column(sql: &mut Vec<String>, table: &str, col: &str, op: &Value) -> Result<()> {
    let mut alter = |clause: &str| {
        sql.push(format!("ALTER TABLE {table} ALTER COLUMN {col} {clause}"));
    };
    if op.get("identity") == Some(&Value::Null) {
        alter("DROP IDENTITY IF EXISTS");
    }
    if op.get("type").is_some() {
        alter(&format!("TYPE {}", sql_type(op)?));
    }
    if op.get("notNull").is_some() {
        alter(if flag(op, "notNull")? {
            "SET NOT NULL"
        } else {
            "DROP NOT NULL"
        });
    }
    if op.get("defaultValue") == Some(&Value::Null)
        || op.get("defaultExpression") == Some(&Value::Null)
    {
        alter("DROP DEFAULT");
    }
    if let Some(value) = default_value(op)? {
        alter(&format!("SET DEFAULT {value}"));
    }
    if let Some(mode) = identity(op)? {
        alter(&format!("ADD GENERATED {mode} AS IDENTITY"));
    }
    Ok(())
}

fn statements(table: &Table<'_>, mode: &str, operations: &[Value]) -> Result<Vec<String>> {
    let mut sql = Vec::new();
    let relation = &table.sql;
    let schema = quote(table.schema);
    if mode == "create" {
        let definitions = operations
            .iter()
            .filter(|op| op["kind"] == "column")
            .map(column)
            .collect::<Result<Vec<_>>>()?;
        if definitions.is_empty() {
            return Err("创建表至少需要一列。".into());
        }
        sql.push(format!(
            "CREATE TABLE {relation} (\n  {}\n)",
            definitions.join(",\n  ")
        ));
    }
    for op in operations {
        let kind = op["kind"].as_str().ok_or("无效的结构变更。")?;
        if mode == "create"
            && !matches!(
                kind,
                "column" | "index" | "primary" | "unique" | "foreign" | "check" | "tableComment"
            )
        {
            return Err("新建表只接受列、索引、约束和注释定义。".into());
        }
        let field = if kind == "tableComment" {
            String::new()
        } else {
            quote(name(op, "name")?)
        };
        let comment = text(op, "comment", 4096)?
            .filter(|s| !s.is_empty())
            .map(literal);
        let alter = |clause: String| format!("ALTER TABLE {relation} {clause}");
        match kind {
            "column" | "alterColumn" => {
                if kind == "alterColumn" {
                    alter_column(&mut sql, relation, &field, op)?;
                } else if mode == "alter" {
                    sql.push(alter(format!("ADD COLUMN {}", column(op)?)));
                }
                if comment.is_some() || (kind == "alterColumn" && op.get("comment").is_some()) {
                    let value = comment.as_deref().unwrap_or("NULL");
                    sql.push(format!("COMMENT ON COLUMN {relation}.{field} IS {value}"));
                }
            }
            "renameColumn" => sql.push(alter(format!(
                "RENAME COLUMN {field} TO {}",
                quote(name(op, "to")?)
            ))),
            "dropColumn" => sql.push(alter(format!("DROP COLUMN {field}"))),
            "index" => {
                let method = match op.get("method") {
                    None => String::new(),
                    Some(value) => match value.as_str() {
                        Some("btree") => String::new(),
                        Some(method @ ("hash" | "gin" | "gist" | "brin")) => {
                            format!(" USING {method}")
                        }
                        _ => return Err("无效的索引方法。".into()),
                    },
                };
                let unique = if flag(op, "unique")? { "UNIQUE " } else { "" };
                sql.push(format!(
                    "CREATE {unique}INDEX {field} ON {relation}{method} ({})",
                    columns(op, "columns")?
                ));
                if let Some(value) = comment {
                    sql.push(format!("COMMENT ON INDEX {schema}.{field} IS {value}"));
                }
            }
            "primary" | "unique" | "foreign" | "check" => {
                let clause = match kind {
                    "primary" => format!("PRIMARY KEY ({})", columns(op, "columns")?),
                    "unique" => format!("UNIQUE ({})", columns(op, "columns")?),
                    "foreign" => foreign_key(op)?,
                    _ => format!("CHECK ({})", expression(&op["expression"])?),
                };
                sql.push(alter(format!("ADD CONSTRAINT {field} {clause}")));
                if let Some(value) = comment.filter(|_| kind != "primary") {
                    sql.push(format!(
                        "COMMENT ON CONSTRAINT {field} ON {relation} IS {value}"
                    ));
                }
            }
            "tableComment" => sql.push(format!(
                "COMMENT ON TABLE {relation} IS {}",
                comment.as_deref().unwrap_or("NULL")
            )),
            "dropIndex" => sql.push(format!("DROP INDEX {schema}.{field}")),
            "dropConstraint" => sql.push(alter(format!("DROP CONSTRAINT {field}"))),
            _ => return Err("无效的结构变更。".into()),
        }
    }
    if sql.is_empty() {
        return Err("没有可执行的结构变更。".into());
    }
    Ok(sql)
}

pub(super) async fn run(
    client: &Client,
    table: &Table<'_>,
    input: &Value,
    apply: bool,
    control: &Control,
) -> Result<Value> {
    let mode = input["mode"]
        .as_str()
        .filter(|s| matches!(*s, "create" | "alter"))
        .ok_or("无效的表设计模式。")?;
    let operations = list(input, "operations", 200)?;
    let sql = statements(table, mode, operations)?;
    if mode == "alter" && apply {
        control.check()?;
        let lock = format!("LOCK TABLE {} IN ACCESS EXCLUSIVE MODE", table.sql);
        client.execute(lock.as_str(), &[]).await.map_err(db_error)?;
    }
    for op in operations.iter().filter(|op| op["kind"] == "dropIndex") {
        control.check()?;
        let index = name(op, "name")?;
        let belongs = client.query_opt(
            "SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class tbl ON tbl.oid = i.indrelid
             JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = tbl.relnamespace
             WHERE n.nspname = $1 AND tbl.relname = $2 AND idx.relname = $3",
            &[&table.schema, &table.table, &index],
        ).await.map_err(db_error)?;
        if belongs.is_none() {
            return Err("该索引不属于指定表。".into());
        }
    }
    if apply {
        for statement in &sql {
            control.check()?;
            // Extended protocol rejects multiple statements, including those in expressions.
            client
                .execute(statement.as_str(), &[])
                .await
                .map_err(db_error)?;
        }
    }
    Ok(json!({ "sql": sql.join(";\n\n") + ";" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build(op: Value) -> Result<Vec<String>> {
        let input = json!({"schema":"public", "table":"invoice"});
        statements(&Table::parse(&input)?, "alter", &[op])
    }

    #[test]
    fn designer_restricts_sql_fragments_and_empty_changes() {
        for op in [
            json!({"kind":"column","name":"price","type":"integer); SELECT 1; --"}),
            json!({"kind":"column","name":"x","type":"text","defaultExpression":"now(); SELECT 1"}),
            json!({"kind":"alterColumn","name":"price"}),
            json!({"kind":"index","name":"i","columns":["x","x"]}),
            json!({"kind":"index","name":"i","method":"unknown","columns":["x"]}),
            json!({"kind":"foreign","name":"key","columns":["a"],"referenceColumns":["b","c"]}),
            json!({"kind":"check","name":"check","expression":"x <> 'a'';b'; SELECT 1"}),
        ] {
            assert!(build(op.clone()).is_err(), "{op}");
        }
    }

    #[test]
    fn designer_preserves_quoted_identifiers_and_literal_defaults() -> Result<()> {
        let sql = build(
            json!({"kind":"column","name":"x\"y","type":"numeric(8, -2)[]",
            "defaultValue":"O'Reilly\\n","notNull":true}),
        )?;
        assert_eq!(
            sql,
            [
                r#"ALTER TABLE "public"."invoice" ADD COLUMN "x""y" numeric(8, -2)[] DEFAULT E'O''Reilly\\n' NOT NULL"#
            ]
        );
        let sql = build(json!({"kind":"foreign","name":"fk","columns":["id"],
            "referenceSchema":"sales","referenceTable":"item","referenceColumns":["id"],
            "onUpdate":"CASCADE","onDelete":"SET NULL"}))?;
        assert_eq!(
            sql,
            [
                r#"ALTER TABLE "public"."invoice" ADD CONSTRAINT "fk" FOREIGN KEY ("id") REFERENCES "sales"."item" ("id") ON UPDATE CASCADE ON DELETE SET NULL"#
            ]
        );
        Ok(())
    }
}

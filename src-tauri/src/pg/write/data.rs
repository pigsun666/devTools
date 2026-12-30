use super::{db_error, json, list, name, quote, Client, Control, Result, Table, Value};
use bytes::BytesMut;
use serde_json::Map;
use std::collections::HashSet;
use tokio_postgres::types::{to_sql_checked, Format, IsNull, ToSql, Type};

// The grid stores PostgreSQL's text representation. Bind it in text format so PostgreSQL
// parses the actual destination type, including numeric, JSON, arrays and timestamps.
#[derive(Debug)]
struct Cell<'a>(&'a Value);

impl ToSql for Cell<'_> {
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> std::result::Result<IsNull, Box<dyn std::error::Error + Send + Sync>> {
        match self.0 {
            Value::Null => return Ok(IsNull::Yes),
            Value::String(s) => out.extend_from_slice(s.as_bytes()),
            Value::Bool(_) | Value::Number(_) => {
                out.extend_from_slice(self.0.to_string().as_bytes())
            }
            _ => return Err("无效的单元格值。".into()),
        }
        Ok(IsNull::No)
    }
    fn accepts(_: &Type) -> bool {
        true
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    to_sql_checked!();
}

fn valid_cell(value: &Value, csv: bool) -> bool {
    match value {
        Value::Null => true,
        Value::String(s) => !s.contains('\0') && s.encode_utf16().count() <= 1024 * 1024,
        Value::Bool(_) | Value::Number(_) => !csv,
        _ => false,
    }
}

#[derive(Default)]
struct Columns {
    names: HashSet<String>,
    editable: HashSet<String>,
    primary: Vec<String>,
}

async fn columns(client: &Client, table: &Table<'_>, control: &Control) -> Result<Columns> {
    // Keep the column/primary-key snapshot valid until the last statement in this batch.
    control.check()?;
    let lock = format!("LOCK TABLE {} IN ROW EXCLUSIVE MODE", table.sql);
    client.execute(lock.as_str(), &[]).await.map_err(db_error)?;
    control.check()?;
    let rows = client
        .query(
            "SELECT a.attname, a.attgenerated = '' AND a.attidentity <> 'a',
                    coalesce(a.attnum = ANY(pk.conkey), false)
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
             LEFT JOIN pg_catalog.pg_constraint pk ON pk.conrelid = c.oid AND pk.contype = 'p'
             WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p')
               AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attnum",
            &[&table.schema, &table.table],
        )
        .await
        .map_err(db_error)?;
    let mut columns = Columns::default();
    for row in rows {
        let name: String = row.get(0);
        if row.get(1) {
            columns.editable.insert(name.clone());
        }
        if row.get(2) {
            columns.primary.push(name.clone());
        }
        columns.names.insert(name);
    }
    Ok(columns)
}

type Fields = Map<String, Value>;

fn fields<'a>(operation: &'a Value, key: &str) -> Result<&'a Fields> {
    operation[key]
        .as_object()
        .filter(|data| data.values().all(|cell| valid_cell(cell, false)))
        .ok_or_else(|| format!("无效的行数据：{key}"))
}

fn statement<'a>(
    table: &Table<'_>,
    columns: &Columns,
    operation: &'a Value,
    single_update: bool,
) -> Result<(String, Vec<Cell<'a>>)> {
    let target = &table.sql;
    let kind = if single_update {
        "update"
    } else {
        operation["kind"].as_str().ok_or("无效的行操作。")?
    };
    let mut params = Vec::new();
    let mut bind = |value: &'a Value| {
        params.push(Cell(value));
        format!("${}", params.len())
    };
    let editable = |key| -> Result<&'a Fields> {
        let data = fields(operation, key)?;
        if !data.keys().all(|name| columns.editable.contains(name)) {
            return Err("所选列不存在或由数据库自动生成。".into());
        }
        Ok(data)
    };
    if kind == "insert" {
        let data = editable("values")?;
        let clause = if data.is_empty() {
            "DEFAULT VALUES".to_owned()
        } else {
            let names = data
                .keys()
                .map(|key| quote(key))
                .collect::<Vec<_>>()
                .join(", ");
            let values = data.values().map(bind).collect::<Vec<_>>().join(", ");
            format!("({names}) VALUES ({values})")
        };
        return Ok((format!("INSERT INTO {target} {clause}"), params));
    }
    let keys = fields(operation, "keys")?;
    if keys.len() != columns.primary.len()
        || !columns
            .primary
            .iter()
            .all(|key| keys.get(key).is_some_and(|v| !v.is_null()))
    {
        return Err("只有包含完整主键的行可以编辑。".into());
    }
    let command = match kind {
        "update" => {
            let changes = editable("changes")?;
            if changes.is_empty() {
                return Err("没有可保存的列。".into());
            }
            let assignments = changes
                .iter()
                .map(|(col, value)| format!("{} = {}", quote(col), bind(value)))
                .collect::<Vec<_>>()
                .join(", ");
            format!("UPDATE {target} SET {assignments}")
        }
        "delete" => format!("DELETE FROM {target}"),
        _ => return Err("无效的行操作。".into()),
    };
    let mut predicates = columns
        .primary
        .iter()
        .map(|key| format!("{} = {}", quote(key), bind(&keys[key])))
        .collect::<Vec<_>>();
    if !single_update && operation.get("original").is_some() {
        for (column, value) in fields(operation, "original")? {
            if !columns.names.contains(column) {
                return Err("表结构已变更，请刷新后重试。".into());
            }
            // Compare the exact snapshot, even for JSON and other types lacking equality.
            let field = quote(column);
            predicates.push(format!(
                "(CASE WHEN {field} IS NOT DISTINCT FROM NULL THEN NULL
                  ELSE pg_catalog.format('%s', {field}) END) IS NOT DISTINCT FROM {}",
                bind(value)
            ));
        }
    }
    Ok((
        format!("{command} WHERE {}", predicates.join(" AND ")),
        params,
    ))
}

pub(super) async fn mutate(
    client: &Client,
    table: &Table<'_>,
    action: &str,
    input: &Value,
    control: &Control,
) -> Result<Value> {
    let operations = if action == "update" {
        std::slice::from_ref(input)
    } else {
        list(input, "operations", 500)?
    };
    if action == "importRows" && operations.iter().any(|op| op["kind"] != "insert") {
        return Err("导入仅支持新增行。".into());
    }
    if serde_json::to_vec(operations)
        .map_err(|e| e.to_string())?
        .len()
        > 16 * 1024 * 1024
    {
        return Err("本次改动超过 16 MB。".into());
    }
    let columns = columns(client, table, control).await?;
    if columns.names.is_empty() || (columns.primary.is_empty() && action != "importRows") {
        return Err("只有带主键的表支持表格编辑。".into());
    }
    let batch = operations
        .iter()
        .map(|op| statement(table, &columns, op, action == "update"))
        .collect::<Result<Vec<_>>>()?;
    for (index, (sql, params)) in batch.iter().enumerate() {
        control.check()?;
        let result = client
            .execute_raw(sql.as_str(), params.iter())
            .await
            .map_err(db_error);
        let reason = match result {
            Ok(1) => continue,
            Ok(_) => "行已删除、被其他会话修改或超出当前账号的写权限。请刷新后重试。".into(),
            Err(message) => message,
        };
        return Err(format!("第 {} 项改动失败：{reason}", index + 1));
    }
    Ok(json!({ "rowCount": batch.len() }))
}

pub(super) async fn import_csv(
    client: &Client,
    table: &Table<'_>,
    input: &Value,
    control: &Control,
) -> Result<Value> {
    let mapping = list(input, "mapping", 500)?;
    let rows = list(input, "rows", 10000)?;
    if serde_json::to_vec(rows).map_err(|e| e.to_string())?.len() > 24 * 1024 * 1024 {
        return Err("CSV 解析后超过导入限制。".into());
    }
    let mut names = Vec::new();
    let mut sources = Vec::new();
    for item in mapping {
        let column = name(item, "column")?;
        if names.contains(&column) {
            return Err("同一个目标列只能选择一次。".into());
        }
        names.push(column);
        sources.push(
            item["source"]
                .as_u64()
                .filter(|n| *n <= 499)
                .ok_or("无效的源列。")? as usize,
        );
    }
    let records = rows
        .iter()
        .map(|row| {
            let line = row["line"]
                .as_u64()
                .filter(|n| *n > 0)
                .ok_or("无效的源行号。")?;
            let values = list(row, "values", 500)?;
            if !values.iter().all(|cell| valid_cell(cell, true)) {
                return Err("无效的 CSV 单元格值。".to_owned());
            }
            Ok((line, values))
        })
        .collect::<Result<Vec<_>>>()?;

    control.check()?;
    client
        .batch_execute("SET CONSTRAINTS ALL IMMEDIATE")
        .await
        .map_err(db_error)?;
    let columns = columns(client, table, control).await?;
    if !names.iter().all(|name| columns.editable.contains(*name)) {
        return Err("映射包含无法写入的列。".into());
    }
    let fields = names
        .iter()
        .map(|col| quote(col))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = (1..=mapping.len())
        .map(|n| format!("${n}"))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "INSERT INTO {} ({fields}) VALUES ({placeholders})",
        table.sql
    );
    control.check()?;
    let insert = client.prepare(&sql).await.map_err(db_error)?;
    for (line, values) in records {
        control.check()?;
        let message = if sources.iter().any(|index| *index >= values.len()) {
            "源记录缺少映射列。".to_owned()
        } else {
            let params = sources.iter().map(|index| Cell(&values[*index]));
            match client.execute_raw(&insert, params).await {
                Ok(1) => continue,
                Ok(_) => "源记录未写入。".to_owned(),
                Err(error) => db_error(error),
            }
        };
        return Ok(json!({ "inserted": 0, "failed": { "line": line, "message": message } }));
    }
    Ok(json!({ "inserted": rows.len() }))
}

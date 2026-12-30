use super::{
    metadata, name,
    query::{read_cursor, Budget},
    quote, Client, Result, ToSql, Value,
};
use bytes::BytesMut;
use std::collections::HashSet;
use tokio_postgres::types::{to_sql_checked, Format, IsNull, Type};

// UI filter values arrive as PostgreSQL text (including numeric and temporal literals).
// Let the server use the target column's input function, never interpolate the values.
#[derive(Debug)]
struct Filter<'a>(&'a str);

impl ToSql for Filter<'_> {
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> std::result::Result<IsNull, Box<dyn std::error::Error + Send + Sync>> {
        out.extend_from_slice(self.0.as_bytes());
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

const TABLE_INFO: &str = r#"
 SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
        NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS "defaultValue",
        a.attgenerated AS generated, a.attidentity AS identity,
        c.relkind AS "relationKind", array_position(pk.conkey, a.attnum) AS "keyPosition"
 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 JOIN pg_attribute a ON a.attrelid = c.oid
 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 LEFT JOIN pg_constraint pk ON pk.conrelid = c.oid AND pk.contype = 'p'
 WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','v','m')
   AND a.attnum > 0 AND NOT a.attisdropped
 ORDER BY a.attnum"#;

fn criteria<'a>(input: &'a Value, key: &str) -> Result<&'a [Value]> {
    match &input[key] {
        Value::Null => Ok(&[]),
        Value::Array(items) if items.len() <= 20 => Ok(items),
        _ => Err("筛选或排序条件无效。".into()),
    }
}

fn pagination(input: &Value, key: &str, fallback: u64, min: u64, max: u64) -> Result<u64> {
    if input[key].is_null() {
        return Ok(fallback);
    }
    input[key]
        .as_u64()
        .filter(|v| (min..=max).contains(v))
        .ok_or_else(|| "分页参数无效。".into())
}

pub(super) struct Selection<'a> {
    pub(super) sql: String,
    params: Vec<Filter<'a>>,
    columns: Vec<Value>,
    keys: Vec<String>,
}

impl Selection<'_> {
    pub(super) fn args(&self) -> Vec<&(dyn ToSql + Sync)> {
        self.params
            .iter()
            .map(|p| p as &(dyn ToSql + Sync))
            .collect()
    }
}

// Both the grid and the full export use exactly the same predicates, sort
// rules and deterministic tie breakers. Only the grid adds pagination.
pub(super) async fn select<'a>(
    client: &Client,
    input: &'a Value,
    projection: Option<&[&str]>,
) -> Result<Selection<'a>> {
    let schema = name(input, "schema")?;
    let table = name(input, "table")?;
    if !input["match"].is_null() && !matches!(input["match"].as_str(), Some("all" | "any")) {
        return Err("筛选条件无效。".into());
    }
    let columns = metadata(client, TABLE_INFO, &[&schema, &table]).await?;
    let kind = &columns.first().ok_or("未找到可浏览的表或视图。")?["relationKind"];
    let column_ref = |col: &str| -> Result<String> {
        if !columns.iter().any(|c| c["name"] == col) {
            return Err("找不到所选列，请刷新后重试。".into());
        }
        Ok(format!("t.{}", quote(col)))
    };
    let mut keys: Vec<_> = columns
        .iter()
        .filter_map(|c| Some((c["keyPosition"].as_i64()?, c["name"].as_str()?)))
        .collect();
    keys.sort_unstable();
    let keys = keys.into_iter().map(|(_, name)| name).collect::<Vec<_>>();
    let fields = match projection {
        None => "t.*".into(),
        Some(names) => names
            .iter()
            .map(|c| column_ref(c))
            .collect::<Result<Vec<_>>>()?
            .join(", "),
    };
    let mut sql = format!(
        "SELECT {fields} FROM {}.{} AS t",
        quote(schema),
        quote(table)
    );
    let mut params = Vec::new();
    for (index, filter) in criteria(input, "filters")?.iter().enumerate() {
        let column = column_ref(name(filter, "column")?)?;
        let any = match filter["join"].as_str() {
            Some("or") => true,
            Some("and") => false,
            None if filter["join"].is_null() => input["match"] == "any",
            _ => return Err("筛选条件无效。".into()),
        };
        sql.push_str(if index == 0 {
            " WHERE "
        } else if any {
            " OR "
        } else {
            " AND "
        });
        let op = filter["op"].as_str().unwrap_or("");
        if matches!(op, "isNull" | "notNull") {
            sql.push_str(&column);
            sql.push_str(if op == "isNull" {
                " IS NULL"
            } else {
                " IS NOT NULL"
            });
            continue;
        }
        let value = filter["value"]
            .as_str()
            .filter(|s| s.len() <= 8192 && !s.contains('\0'))
            .ok_or("筛选值无效。")?;
        params.push(Filter(value));
        let p = params.len();
        let clause = match op {
            "contains" => format!("strpos({column}::text, ${p}) > 0"),
            "startsWith" => format!("starts_with({column}::text, ${p})"),
            _ => {
                let operator = match op {
                    "eq" => "=",
                    "ne" => "<>",
                    "lt" => "<",
                    "lte" => "<=",
                    "gt" => ">",
                    "gte" => ">=",
                    _ => return Err("筛选操作无效。".into()),
                };
                format!("{column} {operator} ${p}")
            }
        };
        sql.push_str(&clause);
    }
    let mut order = Vec::new();
    let mut sorted = HashSet::new();
    for rule in criteria(input, "sort")? {
        let col = name(rule, "column")?;
        if !sorted.insert(col) {
            return Err("排序列重复。".into());
        }
        let direction = match rule["direction"].as_str() {
            Some("asc") => "ASC",
            Some("desc") => "DESC",
            _ => return Err("排序方向无效。".into()),
        };
        order.push(format!("{} {direction} NULLS LAST", column_ref(col)?));
    }
    for col in &keys {
        if !sorted.contains(col) {
            order.push(column_ref(col)?);
        }
    }
    if keys.is_empty() {
        order.push(
            if kind == "v" {
                "row_to_json(t)::text COLLATE \"C\""
            } else {
                "t.tableoid, t.ctid"
            }
            .into(),
        );
    }
    sql.push_str(&format!(" ORDER BY {}", order.join(", ")));
    let keys = keys.into_iter().map(str::to_owned).collect();
    Ok(Selection {
        sql,
        params,
        columns,
        keys,
    })
}

pub(super) async fn browse(client: &Client, input: &Value) -> Result<Value> {
    let limit = pagination(input, "limit", 100, 1, 500)?;
    let offset = pagination(input, "offset", 0, 0, 10_000_000)?;
    let mut query = select(client, input, None).await?;
    query
        .sql
        .push_str(&format!(" LIMIT {} OFFSET {offset}", limit + 1));
    let mut budget = Budget::default();
    budget.rows = limit as usize;
    let mut result = read_cursor(client, &query.sql, &query.args(), &[], &mut budget).await?;
    let Selection { columns, keys, .. } = query;
    let visible = result["rows"].as_array().map_or(0, Vec::len);
    if visible == 0 && result["truncated"] == true {
        return Err("该行超过工作区显示大小限制。".into());
    }
    result["rowCount"] = visible.into();
    result["hasMore"] = result["truncated"].clone();
    result["primaryKey"] = keys.into();
    result["generated"] = Value::Array(
        columns
            .iter()
            .filter(|c| c["generated"] != "" || c["identity"] == "a")
            .map(|c| c["name"].clone())
            .collect(),
    );
    result["columns"] = Value::Array(columns);
    Ok(result)
}

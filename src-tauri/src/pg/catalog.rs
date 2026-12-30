mod sql;

use super::{databases, db_error, json, metadata, name, quote, Client, Result, Value};

pub(super) async fn lookup(client: &Client, action: &str, input: &Value) -> Result<Value> {
    if matches!(action, "details" | "ddl") {
        return details(client, input, action == "ddl").await;
    }
    if action == "completionColumns" {
        let relations = input["relations"]
            .as_array()
            .filter(|r| (1..=6).contains(&r.len()))
            .ok_or("请选择 1 至 6 个关系。")?;
        for relation in relations {
            name(relation, "schema")?;
            name(relation, "name")?;
        }
        let columns = metadata(
            client,
            sql::COMPLETION_COLUMNS,
            &[&input["relations"].to_string()],
        )
        .await?;
        return Ok(json!({"columns":columns}));
    }
    let database: String = client
        .query_one("SELECT current_database()", &[])
        .await
        .map_err(db_error)?
        .get(0);
    let mut output = json!({"database":database});
    if action == "schemas" || action == "completion" {
        output["schemas"] = Value::Array(metadata(client, sql::SCHEMAS, &[]).await?);
    }
    if action == "objects" || action == "completion" {
        let schema = input["schema"].as_str();
        let kind = input["kind"].as_str();
        let search = input["search"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut objects = metadata(client, sql::OBJECTS, &[&schema, &kind, &search]).await?;
        if action == "completion" {
            objects.extend(metadata(client, sql::BUILTINS, &[]).await?);
        } else if schema.is_none() && kind.is_none() && search.is_none() {
            output["databases"] = databases(client).await?;
        } else {
            output["databases"] = json!([]);
        }
        output["objects"] = Value::Array(objects);
    }
    Ok(output)
}

fn fk_action(code: &Value) -> &'static str {
    match code.as_str() {
        Some("r") => "RESTRICT",
        Some("c") => "CASCADE",
        Some("n") => "SET NULL",
        Some("d") => "SET DEFAULT",
        _ => "NO ACTION",
    }
}

async fn details(client: &Client, input: &Value, ddl_only: bool) -> Result<Value> {
    let schema = name(input, "schema")?;
    let object = name(input, "name")?;
    let kind = input["kind"].as_str().ok_or("请选择对象类型。")?;
    let identity = input["identity"].as_str().unwrap_or("");
    let address = client
        .query_opt(sql::OID, &[&schema, &object, &kind, &identity])
        .await
        .map_err(db_error)?
        .ok_or("找不到所选数据库对象。")?;
    let oid: u32 = address.get(0);
    let class: u32 = address.get(1);
    let mut info = json!({"tableComment":null, "columns":[], "indexes":[], "constraints":[], "dependencies":[], "rules":[], "triggers":[]});
    if matches!(kind, "table" | "view" | "materialized view") {
        let comment: Option<String> = client
            .query_one("SELECT obj_description($1, 'pg_class')", &[&oid])
            .await
            .map_err(db_error)?
            .get(0);
        info["tableComment"] = comment.into();
        for (key, statement) in [
            ("columns", sql::COLUMNS),
            ("indexes", sql::INDEXES),
            ("constraints", sql::CONSTRAINTS),
            ("rules", sql::RULES),
            ("triggers", sql::TRIGGERS),
        ] {
            info[key] = Value::Array(metadata(client, statement, &[&oid]).await?);
        }
        if let Some(constraints) = info["constraints"].as_array_mut() {
            for fk in constraints.iter_mut().filter(|item| item["type"] == "f") {
                fk["onDelete"] = fk_action(&fk["onDeleteCode"]).into();
                fk["onUpdate"] = fk_action(&fk["onUpdateCode"]).into();
            }
        }
    }
    let target = format!("{}.{}", quote(schema), quote(object));
    let ddl = match kind {
        "function" => client
            .query_one("SELECT pg_get_functiondef($1)", &[&oid])
            .await
            .map_err(db_error)?
            .get::<_, String>(0),
        "sequence" => {
            let seq = metadata(client, sql::SEQUENCE, &[&oid])
                .await?
                .pop()
                .ok_or("找不到序列。")?;
            format!("CREATE SEQUENCE {target} AS {}\n  INCREMENT BY {} MINVALUE {} MAXVALUE {}\n  START WITH {} CACHE {} {};",
                text(&seq, "type"), seq["increment"], seq["min"], seq["max"], seq["start"], seq["cache"],
                if seq["cycle"] == true { "CYCLE" } else { "NO CYCLE" })
        }
        _ => {
            let relation = metadata(client, sql::RELATION, &[&schema, &object])
                .await?
                .pop()
                .ok_or("找不到关系。")?;
            let def = text(&relation, "definition")
                .trim_end()
                .trim_end_matches(';');
            match kind {
                "index" => format!("{def};"),
                "view" | "materialized view" => {
                    format!("CREATE {} {target} AS\n{def};", kind.to_uppercase())
                }
                "table" => table_ddl(&target, &relation, &info),
                _ => return Err("无法获取对象定义。".into()),
            }
        }
    };
    if ddl_only {
        return Ok(json!({"sql":ddl}));
    }
    info["dependencies"] = Value::Array(
        metadata(
            client,
            sql::DEPENDENCIES,
            &[&class, &oid, &schema, &object, &kind, &identity],
        )
        .await?,
    );
    info["sql"] = ddl.into();
    Ok(info)
}

fn text<'a>(item: &'a Value, key: &str) -> &'a str {
    item[key].as_str().unwrap_or_default()
}

fn table_ddl(target: &str, relation: &Value, info: &Value) -> String {
    let partition = relation["partitionKey"]
        .as_str()
        .map(|expr| format!(" PARTITION BY {expr}"))
        .unwrap_or_default();
    let mut ddl = if let (Some(bound), Some(schema), Some(name)) = (
        relation["partitionBound"].as_str(),
        relation["parentSchema"].as_str(),
        relation["parentName"].as_str(),
    ) {
        format!(
            "CREATE TABLE {target} PARTITION OF {}.{} {bound}{partition};",
            quote(schema),
            quote(name)
        )
    } else {
        let mut definitions = Vec::new();
        for c in info["columns"].as_array().into_iter().flatten() {
            let mut description = format!("{} {}", quote(text(c, "name")), text(c, "type"));
            if c["identity"] != "" {
                let mode = if c["identity"] == "a" {
                    "ALWAYS"
                } else {
                    "BY DEFAULT"
                };
                description.push_str(&format!(" GENERATED {mode} AS IDENTITY"));
            } else if c["generated"] != "" {
                let mode = if c["generated"] == "v" {
                    "VIRTUAL"
                } else {
                    "STORED"
                };
                description.push_str(&format!(
                    " GENERATED ALWAYS AS ({}) {mode}",
                    text(c, "defaultValue")
                ));
            } else if let Some(default) = c["defaultValue"].as_str() {
                description.push_str(&format!(" DEFAULT {default}"));
            }
            if c["notNull"] == true {
                description.push_str(" NOT NULL");
            }
            definitions.push(description);
        }
        for c in info["constraints"].as_array().into_iter().flatten() {
            if c["type"] != "n" {
                definitions.push(format!(
                    "CONSTRAINT {} {}",
                    quote(text(c, "name")),
                    text(c, "definition")
                ));
            }
        }
        format!(
            "CREATE TABLE {target} (\n  {}\n){partition};",
            definitions.join(",\n  ")
        )
    };
    for index in info["indexes"].as_array().into_iter().flatten() {
        if index["primary"] != true
            && !info["constraints"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|c| {
                    c["name"] == index["name"] && matches!(c["type"].as_str(), Some("u" | "x"))
                })
        {
            ddl.push_str(&format!("\n\n{};", text(index, "definition")));
        }
    }
    ddl
}

use super::{
    check_command, checked_sql, keyword, skip_comments, stream, Budget, Client, Control, Result,
    Scope, Value, MAX_SQL,
};
use crate::{files::Csv, pg::export};
use serde_json::json;

fn ending(sql: &str) -> Option<bool> {
    let mut rest = skip_comments(sql);
    let command = keyword(rest);
    let rollback = match command.to_ascii_uppercase().as_str() {
        "COMMIT" | "END" => false,
        "ROLLBACK" | "ABORT" => true,
        _ => return None,
    };
    rest = skip_comments(&rest[command.len()..]);
    let optional = keyword(rest);
    if matches!(
        optional.to_ascii_uppercase().as_str(),
        "WORK" | "TRANSACTION"
    ) {
        rest = skip_comments(&rest[optional.len()..]);
    }
    rest.is_empty().then_some(rollback)
}

impl Scope {
    pub(in crate::pg) async fn script(
        &mut self,
        client: &Client,
        input: &Value,
        control: &Control,
        mut output: Option<Csv>,
    ) -> Result<Value> {
        let sql = checked_sql(input)?;
        let single = [json!({"text":sql,"line":1})];
        let all = input["statements"]
            .as_array()
            .map_or(&single[..], Vec::as_slice);
        if all.is_empty()
            || all
                .iter()
                .map(|s| s["text"].as_str().map_or(0, str::len))
                .sum::<usize>()
                > MAX_SQL
        {
            return Err("请输入不超过 1 MiB 的 SQL 语句。".into());
        }
        let offset = input["lineOffset"].as_u64().unwrap_or_default();
        let location = |index: usize| {
            format!(
                "第 {} 条（第 {} 行）",
                index + 1,
                offset.saturating_add(all[index]["line"].as_u64().unwrap_or(1))
            )
        };
        let text = |i: usize| all[i]["text"].as_str().unwrap_or_default();
        let command = |i| keyword(text(i)).to_ascii_uppercase();
        let explicit = matches!(command(0).as_str(), "BEGIN" | "START");
        let manual = self.transaction.is_some();
        if explicit && manual {
            return Err("已有手动事务。请先提交或回滚，再运行带事务的脚本。".into());
        }
        let rollback = if explicit {
            ending(text(all.len() - 1))
                .ok_or("事务脚本必须以 COMMIT 或 ROLLBACK 结束，请选中完整的事务。")?
        } else {
            false
        };
        let start = usize::from(explicit);
        let end = all.len() - start;
        if start >= end {
            return Err("事务中没有可执行的语句。".into());
        }
        let mut changed = false;
        for i in start..end {
            let cmd = command(i);
            check_command(&cmd, self.restricted()).map_err(|e| format!("{}{e}", location(i)))?;
            changed |= matches!(cmd.as_str(), "CREATE" | "ALTER" | "DROP");
        }
        if output.is_some()
            && (manual || rollback || !matches!(command(end - 1).as_str(), "SELECT" | "WITH"))
        {
            return Err(
                "请在手动事务外导出，脚本的最后一条查询必须是 SELECT 或 WITH，且不能以回滚结束。"
                    .into(),
            );
        }

        let mut budget = Budget::default();
        let mut results = Vec::new();
        let mut index = 0;
        let execution: Result<()> = async {
            if !manual {
                self.begin(client, explicit.then(|| text(0))).await?;
            }
            for i in start..end {
                index = i;
                control.check()?;
                let result = if let Some(file) = output.as_mut().filter(|_| i == end - 1) {
                    let result =
                        export::script(client, text(i), file, control, &mut budget).await?;
                    file.seal()?;
                    result
                } else {
                    stream(client, text(i), manual, &mut budget, control).await?
                };
                if result["headers"].as_array().is_some_and(|a| !a.is_empty())
                    || (i == end - 1 && results.is_empty())
                {
                    results.push(result)
                }
            }
            if manual {
                control.check()
            } else {
                control.finishing()
            }
        }
        .await;
        if let Err(e) = execution {
            let recovery = if manual {
                "请回滚当前手动事务。"
            } else {
                self.rollback(client).await?;
                "已回滚。"
            };
            return Err(format!("{}执行失败，{recovery} {e}", location(index)));
        }
        let outcome = if manual {
            "pending"
        } else if rollback {
            self.rollback(client).await?;
            "rolledBack"
        } else {
            self.commit(client).await?;
            if let Some(file) = &mut output {
                file.publish_committed()?;
            }
            "committed"
        };
        let mut response = json!({"statementCount":all.len(),"transaction":manual,"catalogChanged":changed && !rollback,"outcome":outcome});
        response["results"] = Value::Array(results);
        Ok(response)
    }
}

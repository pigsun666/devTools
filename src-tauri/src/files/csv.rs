use super::{csv_dialog, file_error, write_file, AtomicFile, Files, Result, Value};
use regex::Regex;
use std::{
    io::{self, Write},
    sync::LazyLock,
};

static NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$").unwrap());

// Keep SQL NULL distinct from an empty string. Quote even plain strings because
// the importer accepts delimiters and line breaks inside quoted cells.
fn cell(out: &mut impl Write, value: &str, protect: bool) -> io::Result<()> {
    out.write_all(b"\"")?;
    if protect
        && (value.starts_with(['\t', '\r', '\n'])
            || value
                .trim_start_matches(|c: char| c.is_whitespace() || c == '\0' || c == '\u{feff}')
                .starts_with(['=', '+', '@', '-']))
    {
        out.write_all(b"'")?;
    }
    for (index, chunk) in value.split('"').enumerate() {
        if index > 0 {
            out.write_all(b"\"\"")?;
        }
        out.write_all(chunk.as_bytes())?;
    }
    out.write_all(b"\"")
}

fn write_result(out: &mut impl Write, headers: &Value, rows: &Value) -> io::Result<()> {
    out.write_all(b"\xef\xbb\xbf")?;
    for row in std::iter::once(headers).chain(rows.as_array().unwrap()) {
        for (index, value) in row.as_array().unwrap().iter().enumerate() {
            if index != 0 {
                out.write_all(b",")?;
            }
            match value {
                Value::Null => cell(out, "", false)?,
                Value::String(s) => cell(out, s, true)?,
                other => cell(out, &other.to_string(), false)?,
            }
        }
        out.write_all(b"\r\n")?;
    }
    Ok(())
}

// The grid's "export displayed results" operation also accepts JSON cells.
// Unlike streaming exports its historical representation of NULL is "".
pub async fn export_csv(headers: &Value, rows: &Value) -> Result<Value> {
    let cols = headers
        .as_array()
        .filter(|a| {
            a.len() <= 500
                && a.iter()
                    .all(|v| v.as_str().is_some_and(|h| h.encode_utf16().count() <= 500))
        })
        .ok_or("无效的 CSV 列名。")?;
    rows.as_array()
        .filter(|a| {
            a.len() <= 25_000
                && a.iter()
                    .all(|v| v.as_array().is_some_and(|r| r.len() == cols.len()))
        })
        .ok_or("无效的 CSV 行数据。")?;
    let Some(path) = csv_dialog("results").await? else {
        return Ok(false.into());
    };
    let (headers, rows) = (headers.clone(), rows.clone());
    tokio::task::spawn_blocking(move || {
        write_file(path, |writer| write_result(writer, &headers, &rows))
    })
    .await
    .map_err(file_error)??;
    Ok(true.into())
}

pub struct Csv {
    file: Option<AtomicFile>,
    files: Files,
    ticket: String,
    header: bool,
    bom: bool,
    eol: &'static [u8],
    numeric: Vec<bool>,
    rows: u64,
    sealed: bool,
}

impl Csv {
    pub(super) fn new(file: AtomicFile, files: Files, ticket: String) -> Self {
        Self {
            file: Some(file),
            files,
            ticket,
            header: true,
            bom: true,
            eol: b"\r\n",
            numeric: Vec::new(),
            rows: 0,
            sealed: false,
        }
    }

    pub(crate) fn format(&mut self, options: &Value) -> Result<()> {
        let invalid = "CSV 导出格式无效。";
        if !self.numeric.is_empty() {
            return Err("CSV 已开始写入。".into());
        }
        self.header = options["header"].as_bool().ok_or(invalid)?;
        self.bom = options["bom"].as_bool().ok_or(invalid)?;
        self.eol = match options["lineEnding"].as_str() {
            Some("lf") => b"\n",
            Some("crlf") => b"\r\n",
            _ => return Err(invalid.into()),
        };
        Ok(())
    }

    pub fn begin(&mut self, headers: &[String], types: &[u32]) -> Result<()> {
        if headers.is_empty() || headers.len() != types.len() {
            return Err("末条查询没有可导出的列。".into());
        }
        if !self.numeric.is_empty() {
            return Err("CSV 已开始写入。".into());
        }
        self.numeric = types
            .iter()
            .map(|oid| matches!(oid, 20 | 21 | 23 | 700 | 701 | 1700))
            .collect();
        let writer = &mut self.file.as_mut().unwrap().writer;
        if self.bom {
            writer.write_all(b"\xef\xbb\xbf").map_err(file_error)?;
        }
        if self.header {
            for (i, header) in headers.iter().enumerate() {
                if i > 0 {
                    writer.write_all(b",").map_err(file_error)?;
                }
                cell(writer, header, true).map_err(file_error)?;
            }
            writer.write_all(self.eol).map_err(file_error)?;
        }
        Ok(())
    }

    pub fn row(&mut self, row: &[Option<&str>]) -> Result<()> {
        if self.sealed || self.numeric.is_empty() || row.len() != self.numeric.len() {
            return Err("CSV 行列数无效或文件已结束写入。".into());
        }
        let writer = &mut self.file.as_mut().unwrap().writer;
        for (i, value) in row.iter().enumerate() {
            if i > 0 {
                writer.write_all(b",").map_err(file_error)?;
            }
            if let Some(value) = value {
                let protect = !self.numeric[i] || !NUMBER.is_match(value);
                cell(writer, value, protect).map_err(file_error)?;
            }
        }
        writer.write_all(self.eol).map_err(file_error)?;
        self.rows += 1;
        Ok(())
    }

    pub fn count(&self) -> u64 {
        self.rows
    }

    pub fn seal(&mut self) -> Result<()> {
        if self.numeric.is_empty() {
            return Err("未收到要导出的查询结果。".into());
        }
        if !self.sealed {
            self.file.as_mut().unwrap().sync()?;
            self.sealed = true;
        }
        Ok(())
    }

    pub fn publish_committed(&mut self) -> Result<()> {
        self.publish(true)
    }

    pub(crate) fn publish_table(&mut self) -> Result<()> {
        self.publish(false)
    }

    fn publish(&mut self, committed: bool) -> Result<()> {
        if !self.sealed {
            return Err("CSV 文件尚未完成写入。".into());
        }
        let file = self.file.take().ok_or("CSV 文件已结束写入。")?;
        let mut tickets = self.files.0.lock().unwrap();
        let result = file.publish(committed);
        if result.is_ok() || committed {
            tickets.retain(|d| d.id != self.ticket);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    #[test]
    fn grid_csv_escapes_json_quotes_and_spreadsheet_formulas() {
        let mut bytes = vec![];
        write_result(
            &mut bytes,
            &json!(["a", "b", "c", "d"]),
            &json!([[null,{"n":1}," \t=1",-42],["","\"","\n","@x"]]),
        )
        .unwrap();
        assert_eq!(String::from_utf8(bytes).unwrap(),
            "\u{feff}\"a\",\"b\",\"c\",\"d\"\r\n\"\",\"{\"\"n\"\":1}\",\"' \t=1\",\"-42\"\r\n\"\",\"\"\"\",\"'\n\",\"'@x\"\r\n");
    }

    #[test]
    fn tickets_are_scoped_retryable_after_cancellation_and_consumed_on_publication() -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("order.csv");
        fs::write(&target, "old").unwrap();
        let files = Files::default();
        let choice = files.register("session", target.clone());
        let id = choice["id"].as_str().unwrap();
        assert!(files.take("other", id).is_err());
        {
            let mut csv = files.take("session", id)?;
            assert!(files.take("session", id).is_err());
            csv.begin(&["a".into()], &[23])?;
            csv.row(&[Some("123")])?;
            assert!(csv.publish_table().is_err());
        }
        assert_eq!(fs::read_to_string(&target).unwrap(), "old");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        let mut csv = files.take("session", id)?;
        csv.begin(
            &["-x".into(), "n".into(), "empty".into(), "null".into()],
            &[25, 1700, 25, 25],
        )?;
        csv.row(&[Some("-1"), Some("-1234567890.0001e+12"), Some(""), None])?;
        csv.seal()?;
        assert_eq!(fs::read_to_string(&target).unwrap(), "old");
        csv.publish_committed()?;
        assert_eq!(fs::read_to_string(&target).unwrap(),
            "\u{feff}\"'-x\",\"n\",\"empty\",\"null\"\r\n\"'-1\",\"-1234567890.0001e+12\",\"\",\r\n");
        assert!(files.take("session", id).is_err());
        Ok(())
    }

    #[test]
    fn failed_postcommit_rename_preserves_complete_recovery_copy() -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("blocked");
        fs::create_dir(&target).unwrap();
        let files = Files::default();
        let ticket = files.register("a", target);
        let mut csv = files.take("a", ticket["id"].as_str().unwrap())?;
        csv.begin(&["n".into()], &[23])?;
        csv.seal()?;
        let err = csv.publish_committed().unwrap_err();
        assert!(err.contains("请勿重复执行脚本"));
        let recovered = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path.is_file())
            .unwrap();
        assert_eq!(fs::read_to_string(recovered).unwrap(), "\u{feff}\"n\"\r\n");
        Ok(())
    }
}

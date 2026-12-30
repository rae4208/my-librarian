//! Tìm kiếm toàn văn trong thư viện (máy tính): lập chỉ mục chữ của EPUB/TXT/FB2
//! (PDF đã chuyển EPUB cũng vào đây; PDF gốc font subset trích bằng Rust không tin cậy
//! nên không đưa vào — chuyển sang EPUB trước). Chỉ mục xây dần, mỗi lần tìm xây thêm
//! một ít để không khóa giao diện.

use crate::error::Result;
use crate::normalize::simple_key;
use rusqlite::{params, Connection};
use serde::Serialize;
use std::io::Read;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
pub struct Hit {
    pub book_id: i64,
    pub title: String,
    pub authors: String,
    pub format: String,
    pub snippet: String,
    pub count: usize,
}

fn ensure_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS book_text (
            book_id INTEGER PRIMARY KEY,
            mtime INTEGER NOT NULL,
            size INTEGER NOT NULL,
            folded TEXT NOT NULL,
            plain TEXT NOT NULL
        );",
    )?;
    Ok(())
}

fn strip_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
        .replace("&quot;", "\"").replace("&#39;", "'").replace("&nbsp;", " ")
}

pub fn extract(path: &Path, format: &str) -> Option<String> {
    match format {
        "txt" | "fb2" => {
            let raw = std::fs::read(path).ok()?;
            let text = String::from_utf8_lossy(&raw).into_owned();
            Some(if format == "fb2" { strip_tags(&text) } else { text })
        }
        "epub" => {
            let file = std::fs::File::open(path).ok()?;
            let mut zip = zip::ZipArchive::new(file).ok()?;
            let mut out = String::new();
            for i in 0..zip.len() {
                let mut entry = zip.by_index(i).ok()?;
                let name = entry.name().to_lowercase();
                if name.ends_with(".xhtml") || name.ends_with(".html") || name.ends_with(".htm") {
                    let mut s = String::new();
                    if entry.read_to_string(&mut s).is_ok() {
                        out.push_str(&strip_tags(&s));
                        out.push('\n');
                    }
                }
                if out.len() > 8_000_000 {
                    break;
                }
            }
            Some(out)
        }
        _ => None,
    }
}

/// Xây chỉ mục thêm tối đa `budget` cuốn chưa có/cũ. Trả (đã xây, còn thiếu).
pub fn build_some(conn: &Connection, budget: usize) -> Result<(usize, usize)> {
    ensure_table(conn)?;
    let mut st = conn.prepare(
        "SELECT b.id, b.path, b.format, b.mtime, b.size FROM books b
         LEFT JOIN book_text t ON t.book_id = b.id
         WHERE b.status = 'present' AND b.format IN ('epub','txt','fb2')
           AND (t.book_id IS NULL OR t.mtime != b.mtime OR t.size != b.size)
         LIMIT ?1",
    )?;
    let rows: Vec<(i64, String, String, i64, i64)> = st
        .query_map([budget as i64], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
        .collect::<rusqlite::Result<_>>()?;
    drop(st);
    let mut built = 0;
    for (id, path, format, mtime, size) in &rows {
        let text = extract(Path::new(path), format).unwrap_or_default();
        let folded = simple_key(&text);
        conn.execute(
            "INSERT OR REPLACE INTO book_text (book_id, mtime, size, folded, plain) VALUES (?1,?2,?3,?4,?5)",
            params![id, mtime, size, folded, text],
        )?;
        built += 1;
    }
    let missing: i64 = conn.query_row(
        "SELECT COUNT(*) FROM books b LEFT JOIN book_text t ON t.book_id = b.id
         WHERE b.status = 'present' AND b.format IN ('epub','txt','fb2') AND t.book_id IS NULL",
        [],
        |r| r.get(0),
    )?;
    Ok((built, missing as usize))
}

/// Tìm câu/từ (không dấu cũng khớp) trong mọi cuốn đã lập chỉ mục.
pub fn search(conn: &Connection, q: &str, limit: usize) -> Result<Vec<Hit>> {
    ensure_table(conn)?;
    let fq = simple_key(q);
    if fq.trim().len() < 2 {
        return Ok(Vec::new());
    }
    let mut st = conn.prepare(
        "SELECT b.id, b.title, b.authors, b.format, t.folded, t.plain
         FROM book_text t JOIN books b ON b.id = t.book_id
         WHERE b.status = 'present' AND instr(t.folded, ?1) > 0 LIMIT 200",
    )?;
    let rows: Vec<(i64, String, String, String, String, String)> = st
        .query_map([&fq], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut hits: Vec<Hit> = rows
        .into_iter()
        .map(|(book_id, title, authors, format, folded, plain)| {
            let count = folded.matches(&fq).count();
            let pos = folded.find(&fq).unwrap_or(0);
            // simple_key giữ gần nguyên độ dài với tiếng Việt; cắt snippet quanh vị trí theo ký tự.
            let chars: Vec<char> = plain.chars().collect();
            let start = pos.saturating_sub(70);
            let snippet: String = chars.iter().skip(start).take(180).collect();
            Hit { book_id, title, authors, format, snippet: snippet.replace('\n', " "), count }
        })
        .collect();
    hits.sort_by_key(|h| std::cmp::Reverse(h.count));
    hits.truncate(limit);
    Ok(hits)
}

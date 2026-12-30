//! Ghi chú + đánh dấu trích đoạn, khoá theo SHA-256 của sách (xoá sách rồi gửi lại vẫn còn).
//!
//! Bảng `notes` dùng chung hình dạng ở cả DB máy tính (`library.db`) và DB thiết bị
//! (`ipad.db`), tạo lười bằng `CREATE TABLE IF NOT EXISTS` nên không cần migration version.
//! Mỗi note có `uid` ổn định để đồng bộ hai chiều: xoá là xoá mềm (`deleted = 1`),
//! xung đột lấy `updated_at` mới hơn thắng.

use crate::error::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Note {
    pub uid: String,
    pub sha256: String,
    /// epubcfi(...) cho sách chữ; `pdf:<trang>:<x0>,<y0>,<x1>,<y1>` (tỉ lệ 0..1) cho PDF;
    /// `page:<n>` cho truyện tranh; rỗng = note trang hiện tại theo `progress`.
    pub locator: Option<String>,
    pub progress: f64,
    /// Đoạn trích nguyên văn đã bôi chọn (rỗng nếu là note trang).
    pub excerpt: String,
    pub note: String,
    pub color: String,
    pub pinned: bool,
    pub deleted: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Lưu SHA-256 vừa băm vào bảng books phía máy tính (để lần sau khỏi băm lại).
pub fn cache_full_hash(conn: &Connection, id: i64, hash: &str, size: i64, mtime: i64) -> Result<()> {
    conn.execute(
        "UPDATE books SET full_hash = ?1, hash_size = ?2, hash_mtime = ?3 WHERE id = ?4",
        params![hash, size, mtime, id],
    )?;
    Ok(())
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

pub fn ensure_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS notes (
            uid TEXT PRIMARY KEY,
            sha256 TEXT NOT NULL,
            locator TEXT,
            progress REAL NOT NULL DEFAULT 0,
            excerpt TEXT NOT NULL DEFAULT '',
            note TEXT NOT NULL DEFAULT '',
            color TEXT NOT NULL DEFAULT 'gold',
            pinned INTEGER NOT NULL DEFAULT 0,
            deleted INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS notes_sha ON notes(sha256, pinned, progress);",
    )?;
    Ok(())
}

fn row(r: &rusqlite::Row) -> rusqlite::Result<Note> {
    Ok(Note {
        uid: r.get(0)?,
        sha256: r.get(1)?,
        locator: r.get(2)?,
        progress: r.get(3)?,
        excerpt: r.get(4)?,
        note: r.get(5)?,
        color: r.get(6)?,
        pinned: r.get::<_, i64>(7)? != 0,
        deleted: r.get::<_, i64>(8)? != 0,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
    })
}

const COLS: &str = "uid, sha256, locator, progress, excerpt, note, color, pinned, deleted, created_at, updated_at";

/// Note còn sống của một cuốn: ghim lên đầu, rồi theo vị trí trong sách.
pub fn list(conn: &Connection, sha256: &str) -> Result<Vec<Note>> {
    ensure_table(conn)?;
    let mut st = conn.prepare(&format!(
        "SELECT {COLS} FROM notes WHERE sha256 = ?1 AND deleted = 0 ORDER BY pinned DESC, progress, created_at"
    ))?;
    let v = st.query_map([sha256], row)?.collect::<rusqlite::Result<_>>()?;
    Ok(v)
}

/// Mọi note (kể cả đã xoá mềm) để đồng bộ.
pub fn all(conn: &Connection) -> Result<Vec<Note>> {
    ensure_table(conn)?;
    let mut st = conn.prepare(&format!("SELECT {COLS} FROM notes ORDER BY updated_at"))?;
    let v = st.query_map([], row)?.collect::<rusqlite::Result<_>>()?;
    Ok(v)
}

fn new_uid() -> String {
    // Đủ duy nhất cho đồng bộ cá nhân: thời gian ns + bộ đếm tiến trình + ngẫu nhiên hệ thống.
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let t = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("n{:x}-{:x}", t, SEQ.fetch_add(1, Ordering::Relaxed))
}

#[allow(clippy::too_many_arguments)]
pub fn add(
    conn: &Connection,
    sha256: &str,
    locator: Option<&str>,
    progress: f64,
    excerpt: &str,
    note: &str,
    color: &str,
) -> Result<Note> {
    ensure_table(conn)?;
    let t = now();
    let n = Note {
        uid: new_uid(),
        sha256: sha256.into(),
        locator: locator.map(String::from),
        progress: if progress.is_finite() { progress.clamp(0.0, 1.0) } else { 0.0 },
        excerpt: excerpt.chars().take(4000).collect(),
        note: note.into(),
        color: if color.is_empty() { "gold".into() } else { color.into() },
        pinned: false,
        deleted: false,
        created_at: t,
        updated_at: t,
    };
    upsert(conn, &n)?;
    Ok(n)
}

/// Sửa nội dung/màu/ghim. Trả note sau sửa (None nếu không còn).
pub fn update(conn: &Connection, uid: &str, note: &str, color: &str, pinned: bool) -> Result<Option<Note>> {
    ensure_table(conn)?;
    conn.execute(
        "UPDATE notes SET note = ?2, color = ?3, pinned = ?4, updated_at = ?5 WHERE uid = ?1 AND deleted = 0",
        params![uid, note, color, pinned as i64, now()],
    )?;
    get(conn, uid)
}

/// Xoá mềm để đồng bộ được sang máy kia.
pub fn remove(conn: &Connection, uid: &str) -> Result<()> {
    ensure_table(conn)?;
    conn.execute(
        "UPDATE notes SET deleted = 1, updated_at = ?2 WHERE uid = ?1",
        params![uid, now()],
    )?;
    Ok(())
}

pub fn get(conn: &Connection, uid: &str) -> Result<Option<Note>> {
    ensure_table(conn)?;
    let n = conn
        .query_row(&format!("SELECT {COLS} FROM notes WHERE uid = ?1"), [uid], row)
        .optional()?;
    Ok(n)
}

fn upsert(conn: &Connection, n: &Note) -> Result<()> {
    conn.execute(
        &format!("INSERT OR REPLACE INTO notes ({COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)"),
        params![
            n.uid,
            n.sha256,
            n.locator,
            n.progress,
            n.excerpt,
            n.note,
            n.color,
            n.pinned as i64,
            n.deleted as i64,
            n.created_at,
            n.updated_at
        ],
    )?;
    Ok(())
}

/// Gộp note từ máy kia: cùng `uid` thì `updated_at` mới hơn thắng. Trả số note đã thay đổi.
pub fn merge(conn: &Connection, incoming: &[Note]) -> Result<usize> {
    ensure_table(conn)?;
    let mut changed = 0;
    for n in incoming {
        match get(conn, &n.uid)? {
            Some(old) if old.updated_at >= n.updated_at => {}
            _ => {
                upsert(conn, n)?;
                changed += 1;
            }
        }
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn add_update_pin_delete_and_merge() {
        let c = Connection::open_in_memory().unwrap();
        let a = add(&c, "sha1", Some("epubcfi(/6/4)"), 0.2, "đoạn trích", "", "gold").unwrap();
        let b = add(&c, "sha1", None, 0.5, "", "note trang", "pink").unwrap();
        assert_eq!(list(&c, "sha1").unwrap().len(), 2);

        // Ghim b lên đầu dù progress lớn hơn.
        update(&c, &b.uid, "note trang (sửa)", "pink", true).unwrap();
        let v = list(&c, "sha1").unwrap();
        assert_eq!(v[0].uid, b.uid);
        assert!(v[0].pinned);
        assert_eq!(v[0].note, "note trang (sửa)");

        // Xoá mềm: biến khỏi list nhưng còn trong all() để đồng bộ.
        remove(&c, &a.uid).unwrap();
        assert_eq!(list(&c, "sha1").unwrap().len(), 1);
        assert_eq!(all(&c).unwrap().len(), 2);

        // Merge: bản cũ hơn không ghi đè, bản mới hơn thắng, note lạ được thêm.
        let mut stale = v[0].clone();
        stale.note = "cũ".into();
        stale.updated_at -= 10;
        assert_eq!(merge(&c, &[stale]).unwrap(), 0);
        let mut fresh = v[0].clone();
        fresh.note = "mới từ máy kia".into();
        fresh.updated_at += 10;
        let other = Note { uid: "n-khac".into(), ..fresh.clone() };
        assert_eq!(merge(&c, &[fresh, other]).unwrap(), 2);
        assert_eq!(get(&c, &b.uid).unwrap().unwrap().note, "mới từ máy kia");
    }
}

//! Hàng chờ xoá khi duyệt nghi trùng thủ công.
//!
//! Bấm "Giữ bản này" chỉ ghi một dòng vào bảng `suspect_queue` (tức thì) – giao diện sang nhóm kế ngay. Một luồng nền
//! ([`process_next`] gọi lặp) đưa các bản còn lại vào Thùng rác, dồn chung một lô trong Hoạt động, và chỉ tính lại số
//! liệu trùng / nghi trùng MỘT lần khi hàng chờ hết (tính lại sau mỗi nhóm mất vài giây với thư viện lớn – đó là lý do
//! duyệt tay từng chậm hơn tự dọn). Hàng chờ nằm trong DB nên đóng app giữa chừng không mất: lần mở sau xoá tiếp.
//! Nhóm đang chờ xoá không hiện lại ở "Nghi trùng" (xem [`queued_ids`]).

use crate::config::Config;
use crate::db::{self, Book};
use crate::dedupe::{self, Decision};
use crate::error::Result;
use crate::trash::{self, TrashItem, TrashReport, Trasher};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashSet;
use std::sync::atomic::AtomicBool;

/// Loại lô trong Hoạt động (cùng loại với tự dọn nghi trùng: "sổ sách đã xoá" ghi nhớ các cuốn này).
pub const KIND: &str = "dedupe_suspect";

/// Một nhóm đã duyệt chờ xoá: giữ `keep_id` (âm = mục "đã xoá trước đây": xoá mọi bản đang có), xoá `drop_ids`,
/// ghi "Giữ tất cả" giữa bản giữ và `ghost_ids` để nhóm không hiện lại.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct Entry {
    pub keep_id: i64,
    pub drop_ids: Vec<i64>,
    #[serde(default)]
    pub ghost_ids: Vec<i64>,
}

/// Ghi một nhóm vào hàng chờ; trả số nhóm đang chờ. Giảm ngay số nghi trùng trên badge (luồng nền tính lại chính
/// xác khi xong).
pub fn enqueue(conn: &Connection, e: &Entry) -> Result<usize> {
    conn.execute(
        "INSERT INTO suspect_queue(keep_id, drop_ids, ghost_ids, queued_at) VALUES (?1, ?2, ?3, ?4)",
        params![e.keep_id, serde_json::to_string(&e.drop_ids)?, serde_json::to_string(&e.ghost_ids)?, db::now()],
    )?;
    crate::report::adjust_suspects(conn, -1)?;
    pending(conn)
}

/// Số nhóm đang chờ xoá.
pub fn pending(conn: &Connection) -> Result<usize> {
    Ok(conn.query_row("SELECT COUNT(*) FROM suspect_queue", [], |r| r.get::<_, i64>(0))? as usize)
}

/// Mọi id sách (giữ + xoá) trong các nhóm đang chờ – nhóm nghi trùng chứa một trong số này không hiện lại / không bị
/// tự dọn (tự dọn có thể chọn bản giữ khác với bản người dùng đã chọn).
pub fn queued_ids(conn: &Connection) -> Result<HashSet<i64>> {
    let mut st = conn.prepare("SELECT keep_id, drop_ids FROM suspect_queue")?;
    let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
    let mut out = HashSet::new();
    for row in rows {
        let (k, d) = row?;
        if k > 0 {
            out.insert(k);
        }
        out.extend(serde_json::from_str::<Vec<i64>>(&d).unwrap_or_default());
    }
    Ok(out)
}

/// Bỏ các nhóm có sách đang chờ xoá.
pub fn exclude_queued(conn: &Connection, groups: Vec<dedupe::SuspectGroup>) -> Result<Vec<dedupe::SuspectGroup>> {
    let q = queued_ids(conn)?;
    if q.is_empty() {
        return Ok(groups);
    }
    Ok(groups.into_iter().filter(|g| !g.members.iter().any(|b| q.contains(&b.id))).collect())
}

/// Kết quả xử lý một nhóm trong hàng chờ.
pub enum Next {
    /// Hàng chờ trống.
    Empty,
    /// Đã xử lý một nhóm (kể cả khi có file không xoá được – xem `failures`).
    Done(TrashReport),
}

/// Xử lý nhóm cũ nhất trong hàng chờ, ghi vào lô `batch` (tạo bằng [`new_batch`]). Mỗi file xoá xong được ghi DB
/// ngay; dòng hàng chờ chỉ bị bỏ khi nhóm xong (bị dừng giữa chừng thì lần sau làm tiếp – file đã xoá được bỏ qua).
pub fn process_next(
    conn: &Connection,
    cfg: &Config,
    trasher: &dyn Trasher,
    batch: i64,
    cancel: Option<&AtomicBool>,
) -> Result<Next> {
    let row: Option<(i64, i64, String, String)> = conn
        .query_row("SELECT id, keep_id, drop_ids, ghost_ids FROM suspect_queue ORDER BY id LIMIT 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .optional()?;
    let Some((qid, keep_id, drop, ghosts)) = row else { return Ok(Next::Empty) };
    let drop: Vec<i64> = serde_json::from_str(&drop).unwrap_or_default();
    let ghosts: Vec<i64> = serde_json::from_str(&ghosts).unwrap_or_default();
    // Bản giữ được kiểm tra còn nguyên (dung lượng / thời điểm sửa lúc quét) trước khi xoá các bản kia.
    let keeper: Option<Book> = if keep_id > 0 {
        db::get_book(conn, keep_id)?.map(|k| Book { hash_size: Some(k.size), hash_mtime: Some(k.mtime), ..k })
    } else {
        None
    };
    let books: Vec<Book> = drop
        .iter()
        .filter(|&&id| id > 0 && id != keep_id)
        .filter_map(|id| db::get_book(conn, *id).transpose())
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .filter(|b| b.status == "present")
        .collect();
    let note = match &keeper {
        Some(k) => format!("duyệt nghi trùng: giữ {}", k.path),
        None => "duyệt nghi trùng: đã xoá trước đây".to_string(),
    };
    let items: Vec<TrashItem> = books
        .iter()
        .map(|b| TrashItem { book: b, expect: None, keeper: keeper.as_ref(), note: Some(note.clone()) })
        .collect();
    let rep = if keep_id > 0 && keeper.is_none() {
        // Bản giữ không còn trong thư viện: không xoá gì (an toàn), bỏ nhóm khỏi hàng chờ.
        TrashReport { batch_id: batch, ..Default::default() }
    } else {
        trash::trash_items_in_batch(conn, cfg, trasher, batch, KIND, &items, cancel, None)?
    };
    if rep.cancelled || rep.aborted.is_some() {
        return Ok(Next::Done(rep));
    }
    if keep_id > 0 && !ghosts.is_empty() && keeper.is_some() {
        let mut ids = vec![keep_id];
        ids.extend(ghosts);
        dedupe::decide(conn, &ids, Decision::KeepBoth)?;
    }
    conn.execute("DELETE FROM suspect_queue WHERE id = ?1", [qid])?;
    Ok(Next::Done(rep))
}

/// Lô Hoạt động cho một lượt chạy hàng chờ.
pub fn new_batch(conn: &Connection) -> Result<i64> {
    db::new_batch(conn, KIND, Some("duyệt nghi trùng thủ công"))
}

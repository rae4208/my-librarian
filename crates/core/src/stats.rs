//! Thống kê đọc: giây đọc theo ngày theo thiết bị, đồng bộ hai chiều (giữ số lớn hơn
//! cho cùng thiết bị+ngày nên không đếm trùng). Bảng tạo lười ở cả hai DB.

use crate::error::Result;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DayStat {
    pub device: String,
    pub day: String, // YYYY-MM-DD giờ địa phương của thiết bị ghi
    pub seconds: i64,
}

pub fn ensure_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS reading_stats (
            device TEXT NOT NULL,
            day TEXT NOT NULL,
            seconds INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (device, day)
        );",
    )?;
    Ok(())
}

pub fn tick(conn: &Connection, device: &str, day: &str, seconds: i64) -> Result<()> {
    ensure_table(conn)?;
    conn.execute(
        "INSERT INTO reading_stats (device, day, seconds) VALUES (?1, ?2, ?3)
         ON CONFLICT(device, day) DO UPDATE SET seconds = seconds + ?3",
        params![device, day, seconds.clamp(0, 3600)],
    )?;
    Ok(())
}

pub fn all(conn: &Connection) -> Result<Vec<DayStat>> {
    ensure_table(conn)?;
    let mut st = conn.prepare("SELECT device, day, seconds FROM reading_stats ORDER BY day")?;
    let v = st
        .query_map([], |r| Ok(DayStat { device: r.get(0)?, day: r.get(1)?, seconds: r.get(2)? }))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(v)
}

pub fn merge(conn: &Connection, incoming: &[DayStat]) -> Result<usize> {
    ensure_table(conn)?;
    let mut changed = 0;
    for s in incoming {
        changed += conn.execute(
            "INSERT INTO reading_stats (device, day, seconds) VALUES (?1, ?2, ?3)
             ON CONFLICT(device, day) DO UPDATE SET seconds = MAX(seconds, ?3)",
            params![s.device, s.day, s.seconds],
        )?;
    }
    Ok(changed)
}

/// Tổng giây theo ngày (gộp mọi thiết bị), 14 ngày gần nhất tính từ `today` (YYYY-MM-DD).
pub fn summary(conn: &Connection, today: &str) -> Result<Vec<(String, i64)>> {
    ensure_table(conn)?;
    let mut st = conn.prepare(
        "SELECT day, SUM(seconds) FROM reading_stats WHERE day <= ?1 GROUP BY day ORDER BY day DESC LIMIT 60",
    )?;
    let v = st
        .query_map([today], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tick_merge_summary() {
        let c = Connection::open_in_memory().unwrap();
        tick(&c, "phone", "2026-12-31", 600).unwrap();
        tick(&c, "phone", "2026-12-31", 300).unwrap();
        tick(&c, "pc", "2026-12-31", 120).unwrap();
        merge(&c, &[DayStat { device: "phone".into(), day: "2026-12-31".into(), seconds: 500 }]).unwrap();
        let s = summary(&c, "2026-12-31").unwrap();
        assert_eq!(s, vec![("2026-12-31".to_string(), 1020)]);
    }
}

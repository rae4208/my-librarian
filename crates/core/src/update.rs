//! Tự cập nhật từ GitHub Releases của fork `rae4208/my-librarian`.
//!
//! App kiểm tra bản mới nhất, tải file đúng nền tảng về rồi để tầng app cài/thay thế.
//! Mọi lỗi mạng đều trả `Err` để UI báo nhẹ, không chặn app.

use crate::error::{Error, Result};
use serde::Serialize;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

pub const RELEASES_API: &str = "https://api.github.com/repos/rae4208/my-librarian/releases/latest";

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    pub available: bool,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: Option<u64>,
    pub notes: Option<String>,
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout(timeout)
        .user_agent(concat!("my-librarian/", env!("CARGO_PKG_VERSION")))
        .build()
}

/// So sánh version dạng `x.y.z` (bỏ tiền tố `v`, bỏ hậu tố `-...`).
pub fn is_newer(latest: &str, current: &str) -> bool {
    fn parts(v: &str) -> Vec<u64> {
        v.trim()
            .trim_start_matches('v')
            .split(['-', '+'])
            .next()
            .unwrap_or("")
            .split('.')
            .map(|p| p.parse().unwrap_or(0))
            .collect()
    }
    let (a, b) = (parts(latest), parts(current));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    false
}

/// Kiểm tra bản mới nhất trên GitHub Releases. `asset_suffix` là đuôi file của nền tảng
/// (vd `.apk` cho Android, `-windows.exe` cho Windows portable).
pub fn check(asset_suffix: &str) -> Result<UpdateInfo> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let resp = match agent(Duration::from_secs(20))
        .get(RELEASES_API)
        .set("Accept", "application/vnd.github+json")
        .call()
    {
        Ok(r) => r,
        // Chưa có Release nào (404) không phải lỗi: coi như đang dùng bản mới nhất.
        Err(ureq::Error::Status(404, _)) => {
            return Ok(UpdateInfo {
                latest: current.clone(),
                current,
                available: false,
                asset_name: None,
                asset_url: None,
                asset_size: None,
                notes: None,
            });
        }
        Err(ureq::Error::Status(code, _)) => {
            return Err(Error::msg(format!(
                "Chưa kiểm tra được bản mới (máy chủ trả mã {code}). Thử lại sau nhé."
            )));
        }
        Err(_) => {
            return Err(Error::msg(
                "Chưa kiểm tra được bản mới — kiểm tra kết nối mạng rồi thử lại nhé.",
            ));
        }
    };
    let v: serde_json::Value = serde_json::from_reader(resp.into_reader())
        .map_err(|e| Error::msg(format!("GitHub trả dữ liệu lạ: {e}")))?;
    let latest = v["tag_name"]
        .as_str()
        .unwrap_or("")
        .trim_start_matches('v')
        .to_string();
    if latest.is_empty() {
        return Ok(UpdateInfo { latest: current.clone(), current, available: false, asset_name: None, asset_url: None, asset_size: None, notes: None });
    }
    let asset = v["assets"].as_array().and_then(|assets| {
        assets
            .iter()
            .find(|a| a["name"].as_str().is_some_and(|n| n.ends_with(asset_suffix)))
    });
    Ok(UpdateInfo {
        available: is_newer(&latest, &current),
        current,
        latest,
        asset_name: asset.and_then(|a| a["name"].as_str().map(str::to_string)),
        asset_url: asset.and_then(|a| a["browser_download_url"].as_str().map(str::to_string)),
        asset_size: asset.and_then(|a| a["size"].as_u64()),
        notes: v["body"].as_str().map(str::to_string),
    })
}

/// Tải file cập nhật về `dest` (ghi file tạm rồi đổi tên). Chỉ nhận link GitHub.
pub fn download(url: &str, dest: &Path) -> Result<u64> {
    if !(url.starts_with("https://github.com/") || url.starts_with("https://objects.githubusercontent.com/")) {
        return Err(Error::msg("Link tải cập nhật không phải của GitHub"));
    }
    let resp = agent(Duration::from_secs(600))
        .get(url)
        .call()
        .map_err(|e| Error::msg(format!("Tải bản mới lỗi: {e}")))?;
    let tmp = dest.with_extension("download");
    let mut reader = resp.into_reader();
    let mut file = std::fs::File::create(&tmp)?;
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        use std::io::Write;
        file.write_all(&buf[..n])?;
        total += n as u64;
    }
    drop(file);
    if total == 0 {
        let _ = std::fs::remove_file(&tmp);
        return Err(Error::msg("File tải về trống"));
    }
    std::fs::rename(&tmp, dest)?;
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::is_newer;

    #[test]
    fn version_compare() {
        assert!(is_newer("v0.1.2", "0.1.1"));
        assert!(is_newer("0.2.0", "0.1.9"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(!is_newer("v0.1.1", "0.1.1"));
        assert!(!is_newer("0.1.0", "0.1.1"));
        assert!(!is_newer("0.1.1", "0.1.1-beta"));
    }
}

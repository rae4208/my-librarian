//! Chuẩn bị hộp thư đến trước khi phân loại (`triage.rs`):
//! - **tự giải nén** file nén `.zip` / `.rar` (cả bộ nhiều phần `x.part1.rar`, `x.part2.rar`…) / `.7z` vào thư mục
//!   cùng tên cạnh nó, xong thì **xoá hẳn** file nén (không qua Thùng rác – cho nhẹ ổ). File nén lỗi (hỏng, có mật
//!   khẩu, bộ nhiều phần thiếu phần) cũng bị xoá hẳn. File nén trong file nén được giải tiếp (tối đa
//!   [`MAX_ROUNDS`] lớp);
//! - **đóng gói lại** thư mục EPUB đã bị bung (có `mimetype` + `META-INF/container.xml`) thành một file `.epub`.
//!
//! An toàn: giải nén vào thư mục tạm (`.mylib-unpack-…`) rồi mới đổi tên, nên dừng giữa chừng / lỗi không để lại nửa
//! chừng (thư mục tạm sót lại từ lần trước bị xoá ở lần sau); thiếu một mục là coi cả file nén lỗi và giữ nguyên file
//! nén; tên trong file nén không bao giờ thoát ra ngoài thư mục đích (`..`, ổ đĩa, đường dẫn tuyệt đối bị bỏ); không
//! đủ chỗ trống, ổ ghi lỗi hay đọc ổ lỗi (không phải lỗi của file) thì giữ file nén, lần sau thử lại.
//!
//! Thứ tự: giải nén hết mọi file nén một lượt rồi mới phân loại cả hộp thư đến một lần – nhanh hơn xen kẽ "giải nén
//! một file → phân loại", vì mỗi lần phân loại phải đọc lại danh sách thể loại / thư mục đích trên ổ chậm.
//!
//! Tiến trình: bước `triage_extract` (x / y file nén), nhịp theo từng MB đã ghi (RAR: theo dung lượng file đang ghi
//! tăng lên), kiểm tra huỷ giữa các khối – file nén vài GB trên ổ USB chậm vẫn không bị bộ giám sát coi là treo.

use crate::trash::Trasher;
use crate::{OnStep, Step};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

/// Đuôi file nén được tự giải nén.
pub const ARCHIVE_EXT: &[&str] = &["zip", "rar", "7z"];
/// Số lớp file-nén-trong-file-nén tối đa.
pub const MAX_ROUNDS: usize = 3;
/// Tiền tố thư mục tạm khi giải nén / đóng gói.
const TMP_PREFIX: &str = ".mylib-unpack-";
/// Chừa lại chỗ trống tối thiểu sau khi giải nén.
const SPARE_BYTES: u64 = 512 * 1024 * 1024;
const JUNK_DIRS: &[&str] = &["caltrash", ".caltrash", "__macosx"];

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct UnpackReport {
    /// File nén đã giải nén (bộ nhiều phần tính là một).
    pub extracted: usize,
    /// Thư mục EPUB bị bung đã đóng gói lại thành `.epub`.
    pub repacked: usize,
    /// File nén lỗi (hỏng, có mật khẩu, bộ nhiều phần thiếu phần) đã bị xoá hẳn: `đường dẫn: lý do`.
    pub deleted_broken: Vec<String>,
    /// Không giải nén được vì lý do không phải của file (ổ ghi lỗi, không đủ chỗ…) – để nguyên, lần sau thử lại.
    pub failures: Vec<String>,
    pub cancelled: bool,
}

pub struct UnpackOptions<'a> {
    pub cancel: Option<&'a AtomicBool>,
    pub progress: Option<OnStep<'a>>,
}

fn ext_of(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// File nén thật (không phải file `._x.zip` macOS sinh ra kèm – chỉ chứa thuộc tính, vài KB).
pub fn is_archive(p: &Path) -> bool {
    let hidden = p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.'));
    !hidden && ARCHIVE_EXT.contains(&ext_of(p).as_str())
}

fn is_junk_dir(name: &str) -> bool {
    JUNK_DIRS.iter().any(|j| name.eq_ignore_ascii_case(j))
}

/// Phần thứ n (từ 1) của bộ RAR nhiều phần kiểu mới (`x.part01.rar`), `None` nếu không phải.
fn rar_part_number(name: &str) -> Option<(String, usize, usize)> {
    let lower = name.to_lowercase();
    let stem = lower.strip_suffix(".rar")?;
    let i = stem.rfind(".part")?;
    let digits = &stem[i + 5..];
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((name[..i].to_string(), digits.parse().ok()?, digits.len()))
}

/// Mọi phần của một bộ RAR cạnh `first` (gồm cả nó): `x.partNN.rar`, hoặc kiểu cũ `x.rar` + `x.r00`, `x.r01`….
fn rar_volumes(first: &Path) -> Vec<PathBuf> {
    let Some(dir) = first.parent() else { return vec![first.to_path_buf()] };
    let name = first.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut v = vec![first.to_path_buf()];
    let new_style = rar_part_number(&name).map(|(base, _, _)| base.to_lowercase());
    let old_stem = first.file_stem().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        crate::progress::pulse();
        let p = e.path();
        if p == first || !e.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let n = e.file_name().to_string_lossy().into_owned();
        let same = match &new_style {
            Some(base) => rar_part_number(&n).is_some_and(|(b, _, _)| b.to_lowercase() == *base),
            None => {
                let l = n.to_lowercase();
                l.strip_prefix(&format!("{old_stem}.r"))
                    .is_some_and(|d| d.len() == 2 && d.bytes().all(|b| b.is_ascii_digit()))
            }
        };
        if same {
            v.push(p);
        }
    }
    v.sort();
    v
}

/// Tên trong file nén → đường dẫn tương đối an toàn (bỏ `..`, gốc, ổ đĩa; ký tự Windows không cho phép → `_`).
fn safe_rel(name: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for part in name.split(['/', '\\']) {
        if part.trim() == ".." {
            return None;
        }
        let p = part.trim_end_matches(['.', ' ']).trim_start();
        if p.is_empty() {
            continue;
        }
        let clean: String = p
            .chars()
            .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || c.is_control() { '_' } else { c })
            .collect();
        out.push(clean);
    }
    let ok = out.components().all(|c| matches!(c, Component::Normal(_)));
    (ok && out.components().next().is_some()).then_some(out)
}

fn cancelled(c: Option<&AtomicBool>) -> bool {
    c.is_some_and(|c| c.load(Ordering::Relaxed))
}

fn interrupted() -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::Interrupted, "đã huỷ")
}

/// Chép có nhịp tiến trình (mỗi 1 MB) và kiểm tra huỷ.
fn copy_pulse(r: &mut dyn Read, w: &mut dyn Write, cancel: Option<&AtomicBool>) -> std::io::Result<u64> {
    let mut buf = vec![0u8; 1 << 20];
    let mut total = 0u64;
    loop {
        if cancelled(cancel) {
            return Err(interrupted());
        }
        let n = match r.read(&mut buf) {
            Ok(0) => return Ok(total),
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            // Đọc lỗi khi giải nén = dữ liệu nén hỏng (CRC sai, luồng cụt…): đánh dấu để phân biệt với lỗi ghi.
            Err(e) => return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
        };
        w.write_all(&buf[..n])?;
        total += n as u64;
        crate::progress::pulse();
    }
}

fn write_entry(dest: &Path, rel: &Path, r: &mut dyn Read, cancel: Option<&AtomicBool>) -> std::io::Result<()> {
    let to = dest.join(rel);
    if let Some(p) = to.parent() {
        std::fs::create_dir_all(p)?;
    }
    crate::progress::working_on(&to);
    let mut f = std::io::BufWriter::new(std::fs::File::create(&to)?);
    copy_pulse(r, &mut f, cancel)?;
    f.flush()
}

/// Lỗi giải nén. `broken`: lỗi của chính file nén (hỏng, có mật khẩu, bộ nhiều phần thiếu phần) → xoá file nén;
/// còn lại (ghi đĩa lỗi, hết chỗ, đọc ổ lỗi, huỷ) → giữ nguyên để lần sau thử lại.
struct Fail {
    broken: bool,
    msg: String,
}

fn broken(msg: impl Into<String>) -> Fail {
    Fail { broken: true, msg: msg.into() }
}

fn keep(msg: impl Into<String>) -> Fail {
    Fail { broken: false, msg: msg.into() }
}

/// Lỗi khi ghi một mục: dữ liệu nén hỏng (đọc ra lỗi) là lỗi file nén; lỗi ghi / huỷ thì giữ file nén.
fn entry_fail(rel: &Path, e: std::io::Error) -> Fail {
    let msg = format!("{}: {e}", rel.display());
    if e.kind() == std::io::ErrorKind::InvalidData {
        broken(msg)
    } else {
        keep(msg)
    }
}

fn rar_fail(e: unrar::error::UnrarError) -> Fail {
    use unrar::error::Code;
    let is_broken = matches!(
        e.code,
        Code::BadData
            | Code::BadArchive
            | Code::UnknownFormat
            | Code::EOpen
            | Code::MissingPassword
            | Code::BadPassword
            | Code::EReference
    );
    Fail { broken: is_broken, msg: format!("RAR hỏng / có mật khẩu / thiếu phần: {e}") }
}

/// Tổng dung lượng sau giải nén (đọc danh mục, không giải nén).
fn unpacked_size(p: &Path) -> Result<u64, Fail> {
    match ext_of(p).as_str() {
        "zip" => {
            let f = std::fs::File::open(p).map_err(|e| keep(e.to_string()))?;
            let mut z = zip::ZipArchive::new(f).map_err(|e| broken(format!("ZIP hỏng: {e}")))?;
            let mut s = 0u64;
            for i in 0..z.len() {
                crate::progress::pulse();
                s += z.by_index_raw(i).map_err(|e| broken(format!("ZIP hỏng: {e}")))?.size();
            }
            Ok(s)
        }
        "rar" => {
            let mut a = unrar::Archive::new(p).open_for_listing().map_err(rar_fail)?;
            let mut s = 0u64;
            for h in a.by_ref() {
                crate::progress::pulse();
                s += h.map_err(rar_fail)?.unpacked_size;
            }
            Ok(s)
        }
        "7z" => {
            let r = sevenz_rust2::ArchiveReader::open(p, sevenz_rust2::Password::empty())
                .map_err(|e| broken(format!("7z hỏng hoặc có mật khẩu: {e}")))?;
            Ok(r.archive().files.iter().map(|f| f.size).sum())
        }
        _ => Err(keep("không phải file nén")),
    }
}

fn extract_zip(p: &Path, dest: &Path, cancel: Option<&AtomicBool>) -> Result<(), Fail> {
    let f = std::fs::File::open(p).map_err(|e| keep(e.to_string()))?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| broken(format!("ZIP hỏng: {e}")))?;
    for i in 0..z.len() {
        let mut e = z.by_index(i).map_err(|e| broken(format!("ZIP hỏng hoặc có mật khẩu: {e}")))?;
        if e.is_dir() {
            continue;
        }
        // Tên mã hoá lạ (không phải UTF-8): `name()` đã giải theo CP437, vẫn dùng được làm tên file.
        let Some(rel) = safe_rel(e.name()) else { continue };
        write_entry(dest, &rel, &mut e, cancel).map_err(|err| entry_fail(&rel, err))?;
    }
    Ok(())
}

fn extract_7z(p: &Path, dest: &Path, cancel: Option<&AtomicBool>) -> Result<(), Fail> {
    let mut r = sevenz_rust2::ArchiveReader::open(p, sevenz_rust2::Password::empty())
        .map_err(|e| broken(format!("7z hỏng hoặc có mật khẩu: {e}")))?;
    let mut failure: Option<Fail> = None;
    let res = r.for_each_entries(|entry, reader| {
        if entry.is_directory {
            return Ok(true);
        }
        let Some(rel) = safe_rel(&entry.name) else {
            std::io::copy(reader, &mut std::io::sink()).map_err(sevenz_rust2::Error::from)?;
            return Ok(true);
        };
        let res = if entry.has_stream {
            write_entry(dest, &rel, reader, cancel)
        } else {
            write_entry(dest, &rel, &mut std::io::empty(), cancel)
        };
        if let Err(e) = res {
            failure = Some(entry_fail(&rel, e));
            return Ok(false);
        }
        Ok(true)
    });
    if let Some(f) = failure {
        return Err(f);
    }
    res.map_err(|e| broken(format!("7z hỏng hoặc có mật khẩu: {e}")))
}

/// RAR: thư viện unrar ghi thẳng ra file (không cho chèn nhịp), nên giải nén ở luồng phụ còn luồng này theo dõi
/// dung lượng file đang ghi: tăng lên → có nhịp. Ổ treo thật thì dung lượng đứng yên và bộ giám sát vẫn phát hiện.
fn extract_rar(p: &Path, dest: &Path, cancel: Option<&AtomicBool>) -> Result<(), Fail> {
    let current: Mutex<Option<PathBuf>> = Mutex::new(None);
    let done = AtomicBool::new(false);
    std::thread::scope(|s| {
        let worker = s.spawn(|| {
            let res = (|| -> Result<(), Fail> {
                let mut a = unrar::Archive::new(p).open_for_processing().map_err(rar_fail)?;
                while let Some(h) = a.read_header().map_err(rar_fail)? {
                    if cancelled(cancel) {
                        return Err(keep("đã huỷ"));
                    }
                    let entry = h.entry();
                    let rel = entry.is_file().then(|| safe_rel(&entry.filename.to_string_lossy())).flatten();
                    a = match rel {
                        Some(rel) => {
                            let to = dest.join(&rel);
                            if let Some(d) = to.parent() {
                                std::fs::create_dir_all(d).map_err(|e| keep(e.to_string()))?;
                            }
                            crate::progress::working_on(&to);
                            if let Ok(mut c) = current.lock() {
                                *c = Some(to.clone());
                            }
                            h.extract_to(&to).map_err(|e| {
                                let f = rar_fail(e);
                                Fail { msg: format!("{}: {}", rel.display(), f.msg), ..f }
                            })?
                        }
                        None => h.skip().map_err(rar_fail)?,
                    };
                }
                Ok(())
            })();
            done.store(true, Ordering::Relaxed);
            res
        });
        let mut last = 0u64;
        while !done.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(300));
            let cur = current.lock().ok().and_then(|c| c.clone());
            if let Some(size) = cur.and_then(|c| std::fs::metadata(c).ok()).map(|m| m.len()) {
                if size != last {
                    last = size;
                    crate::progress::pulse();
                }
            }
        }
        worker.join().unwrap_or_else(|_| Err(keep("luồng giải nén RAR bị lỗi")))
    })
}

/// Tên chưa dùng trong `dir`: `name`, `name (1)`…
fn unique_name(dir: &Path, name: &str, ext: &str) -> PathBuf {
    let with = |n: &str| if ext.is_empty() { dir.join(n) } else { dir.join(format!("{n}.{ext}")) };
    let first = with(name);
    if !first.exists() {
        return first;
    }
    (1..).map(|i| with(&format!("{name} ({i})"))).find(|p| !p.exists()).unwrap()
}

/// Tên thư mục giải nén: tên file nén bỏ đuôi (`x.part1.rar` → `x`).
fn target_name(p: &Path) -> String {
    let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if let Some((base, _, _)) = rar_part_number(&name) {
        return base;
    }
    p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "giai nen".into())
}

/// File nén cùng mọi phần còn lại của nó (bộ RAR nhiều phần).
fn archive_parts(p: &Path) -> Vec<PathBuf> {
    if ext_of(p) == "rar" {
        rar_volumes(p)
    } else {
        vec![p.to_path_buf()]
    }
}

/// Xoá hẳn khỏi ổ (không qua Thùng rác – để ổ nhẹ đi ngay). Bỏ thuộc tính chỉ-đọc nếu có.
fn delete_file(p: &Path) -> std::io::Result<()> {
    crate::progress::working_on(p);
    match std::fs::remove_file(p) {
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            let mut perm = std::fs::metadata(p)?.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            perm.set_readonly(false);
            std::fs::set_permissions(p, perm)?;
            std::fs::remove_file(p)
        }
        r => r,
    }
}

/// Giải nén một file nén (cùng các phần còn lại nếu là bộ nhiều phần) rồi xoá hẳn file nén.
fn unpack_one(p: &Path, cancel: Option<&AtomicBool>) -> Result<PathBuf, Fail> {
    let dir = p.parent().ok_or_else(|| keep("không có thư mục cha"))?;
    let need = unpacked_size(p)?;
    if let Ok(free) = fs4::available_space(dir) {
        if free < need.saturating_add(SPARE_BYTES) {
            return Err(keep(format!(
                "không đủ chỗ trống để giải nén (cần {} MB, còn {} MB)",
                need / 1_048_576,
                free / 1_048_576
            )));
        }
    }
    let name = target_name(p);
    let tmp = dir.join(format!("{TMP_PREFIX}{name}"));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| keep(e.to_string()))?;
    let res = match ext_of(p).as_str() {
        "zip" => extract_zip(p, &tmp, cancel),
        "rar" => extract_rar(p, &tmp, cancel),
        "7z" => extract_7z(p, &tmp, cancel),
        _ => Err(keep("không phải file nén")),
    };
    if let Err(e) = res {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(e);
    }
    let out = unique_name(dir, &name, "");
    if let Err(e) = std::fs::rename(&tmp, &out) {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(keep(format!("không đổi tên được thư mục giải nén: {e}")));
    }
    for part in archive_parts(p) {
        if let Err(e) = delete_file(&part) {
            // Không xoá được file nén: gỡ bản đã giải nén, để lần sau không giải nén thêm một bản `(1)`.
            let _ = std::fs::remove_dir_all(&out);
            return Err(keep(format!("đã giải nén nhưng không xoá được {}: {e}", part.display())));
        }
    }
    Ok(out)
}

/// Thư mục là một EPUB bị bung (`mimetype` ghi `application/epub+zip` và có `META-INF/container.xml`).
fn is_exploded_epub(dir: &Path) -> bool {
    dir.join("META-INF").join("container.xml").is_file()
        && std::fs::read(dir.join("mimetype")).is_ok_and(|b| b.len() < 100 && b.trim_ascii() == b"application/epub+zip")
}

/// Đóng gói thư mục EPUB bị bung thành `<tên thư mục>.epub` cạnh nó (`mimetype` đứng đầu, không nén – đúng chuẩn).
fn repack_epub(dir: &Path, cancel: Option<&AtomicBool>) -> Result<PathBuf, String> {
    let parent = dir.parent().ok_or("không có thư mục cha")?;
    let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = parent.join(format!("{TMP_PREFIX}{name}.epub"));
    let res = (|| -> Result<(), String> {
        let f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        let mut z = zip::ZipWriter::new(std::io::BufWriter::new(f));
        let stored = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        let deflated = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        z.start_file("mimetype", stored).map_err(|e| e.to_string())?;
        z.write_all(b"application/epub+zip").map_err(|e| e.to_string())?;
        let mut files: Vec<PathBuf> = walkdir::WalkDir::new(dir)
            .min_depth(1)
            .into_iter()
            .flatten()
            .filter(|e| e.file_type().is_file())
            .map(|e| e.into_path())
            .collect();
        files.sort();
        for p in files {
            let rel = p.strip_prefix(dir).map_err(|e| e.to_string())?;
            let rel_s =
                rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
            if rel_s == "mimetype" {
                continue;
            }
            crate::progress::working_on(&p);
            z.start_file(rel_s, deflated).map_err(|e| e.to_string())?;
            let mut r = std::fs::File::open(&p).map_err(|e| e.to_string())?;
            copy_pulse(&mut r, &mut z, cancel).map_err(|e| e.to_string())?;
        }
        z.finish().map_err(|e| e.to_string())?.flush().map_err(|e| e.to_string())
    })();
    if let Err(e) = res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    let out = unique_name(parent, &name, "epub");
    std::fs::rename(&tmp, &out).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })?;
    Ok(out)
}

/// Giải nén mọi file nén và đóng gói lại EPUB bị bung trong `inbox` (mô tả ở đầu module).
/// File nén giải nén xong / file nén lỗi bị **xoá hẳn** khỏi ổ; thư mục EPUB bị bung (đã đóng gói lại) vào `trasher`.
pub fn prepare_inbox(inbox: &Path, trasher: &dyn Trasher, opts: &UnpackOptions) -> UnpackReport {
    let mut rep = UnpackReport::default();
    let report = |done: usize, total: usize| {
        if let Some(f) = opts.progress {
            f(Step { phase: "triage_extract", done, total });
        }
    };
    report(0, 0);
    // File nén đã thử mà lỗi trong lần chạy này: không thử lại ở vòng sau.
    let mut tried: HashSet<PathBuf> = HashSet::new();
    for _round in 0..MAX_ROUNDS {
        let mut archives = Vec::new();
        let mut epubs = Vec::new();
        let mut walker = walkdir::WalkDir::new(inbox).min_depth(1).follow_links(false).into_iter();
        while let Some(entry) = walker.next() {
            crate::progress::pulse();
            if cancelled(opts.cancel) {
                rep.cancelled = true;
                return rep;
            }
            let Ok(entry) = entry else { continue };
            let name = entry.file_name().to_string_lossy();
            if entry.file_type().is_dir() {
                if name.starts_with(TMP_PREFIX) {
                    // Thư mục tạm sót lại từ lần trước bị dừng giữa chừng.
                    let _ = std::fs::remove_dir_all(entry.path());
                    walker.skip_current_dir();
                } else if is_junk_dir(&name) {
                    walker.skip_current_dir();
                } else if is_exploded_epub(entry.path()) {
                    epubs.push(entry.path().to_path_buf());
                    walker.skip_current_dir();
                }
                continue;
            }
            if !entry.file_type().is_file() {
                continue;
            }
            if name.starts_with(TMP_PREFIX) {
                let _ = std::fs::remove_file(entry.path());
                continue;
            }
            let p = entry.path();
            if !is_archive(p) || tried.contains(p) {
                continue;
            }
            // Bộ RAR nhiều phần: chỉ mở từ phần đầu (các phần sau đi theo).
            if let Some((_, n, _)) = rar_part_number(&name) {
                if n != 1 {
                    continue;
                }
            }
            archives.push(p.to_path_buf());
        }
        if archives.is_empty() && epubs.is_empty() {
            break;
        }
        let total = archives.len() + epubs.len();
        for (i, dir) in epubs.iter().enumerate() {
            if cancelled(opts.cancel) {
                rep.cancelled = true;
                return rep;
            }
            report(i, total);
            crate::progress::working_on(dir);
            match repack_epub(dir, opts.cancel) {
                Ok(out) => match trasher.trash(dir) {
                    Ok(()) => {
                        rep.repacked += 1;
                        tracing::info!("đóng gói lại EPUB bị bung: {} → {}", dir.display(), out.display());
                    }
                    Err(e) => {
                        let _ = std::fs::remove_file(&out);
                        rep.failures.push(format!("{}: không đưa được vào Thùng rác: {e}", dir.display()));
                    }
                },
                Err(e) if cancelled(opts.cancel) => {
                    let _ = e;
                    rep.cancelled = true;
                    return rep;
                }
                Err(e) => rep.failures.push(format!("{}: không đóng gói được EPUB: {e}", dir.display())),
            }
        }
        for (i, a) in archives.iter().enumerate() {
            if cancelled(opts.cancel) {
                rep.cancelled = true;
                return rep;
            }
            report(epubs.len() + i, total);
            crate::progress::working_on(a);
            tried.insert(a.clone());
            match unpack_one(a, opts.cancel) {
                Ok(out) => {
                    rep.extracted += 1;
                    tracing::info!("giải nén: {} → {} (đã xoá file nén)", a.display(), out.display());
                }
                Err(_) if cancelled(opts.cancel) => {
                    rep.cancelled = true;
                    return rep;
                }
                Err(Fail { broken: true, msg }) => {
                    // File nén hỏng / có mật khẩu / thiếu phần: người dùng muốn xoá luôn cho nhẹ ổ.
                    let mut errs = Vec::new();
                    for part in archive_parts(a) {
                        if let Err(e) = delete_file(&part) {
                            errs.push(format!("{}: {e}", part.display()));
                        }
                    }
                    if errs.is_empty() {
                        tracing::warn!("xoá file nén lỗi: {}: {msg}", a.display());
                        rep.deleted_broken.push(format!("{}: {msg}", a.display()));
                    } else {
                        rep.failures.push(format!("{}: {msg}; không xoá được: {}", a.display(), errs.join("; ")));
                    }
                }
                Err(Fail { msg, .. }) => rep.failures.push(format!("{}: {msg}", a.display())),
            }
        }
        report(total, total);
    }
    rep
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_names() {
        assert_eq!(safe_rel("a/b.epub"), Some(PathBuf::from("a").join("b.epub")));
        assert_eq!(safe_rel("\\x\\y.pdf"), Some(PathBuf::from("x").join("y.pdf")));
        assert_eq!(safe_rel("../evil.txt"), None);
        assert_eq!(safe_rel("a/../../evil"), None);
        assert_eq!(safe_rel("C:/w.txt"), Some(PathBuf::from("C_").join("w.txt")));
        assert_eq!(safe_rel("q?.txt"), Some(PathBuf::from("q_.txt")));
        assert_eq!(safe_rel("/"), None);
    }

    #[test]
    fn rar_parts() {
        assert_eq!(rar_part_number("img.part1.rar"), Some(("img".into(), 1, 1)));
        assert_eq!(rar_part_number("X.Part02.RAR"), Some(("X".into(), 2, 2)));
        assert_eq!(rar_part_number("kh7.rar"), None);
        assert_eq!(target_name(Path::new("a/img.part1.rar")), "img");
        assert_eq!(target_name(Path::new("a/Tứ Thư.rar")), "Tứ Thư");
        assert!(!is_archive(Path::new("a/._x.zip")));
        assert!(is_archive(Path::new("a/x.ZIP")));
    }
}

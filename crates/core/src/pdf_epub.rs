//! Chuyển PDF có text layer sang EPUB để chữ chảy lại theo màn hình.
//!
//! Trích chữ từng trang bằng lopdf, bỏ số trang/header-footer lặp, nhận diện chương
//! từ mục lục PDF hoặc dòng "Chương/Chapter …", dựng EPUB 3 hợp lệ (mimetype,
//! container, OPF, nav). PDF scan ảnh (không có text) báo lỗi rõ ràng, không tạo
//! EPUB rỗng — OCR là việc riêng.

use crate::error::{Error, Result};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, serde::Serialize)]
pub struct ConvertReport {
    pub epub_path: String,
    pub pages: usize,
    pub chapters: usize,
    pub chars: usize,
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Dòng chỉ là số trang / ký hiệu trang lặp ở đầu-cuối trang.
fn is_page_furniture(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() {
        return true;
    }
    let core = t.trim_matches(|c: char| "-–—·•| ".contains(c));
    !core.is_empty() && core.chars().all(|c| c.is_ascii_digit()) && core.len() <= 5
}

/// Làm sạch chữ một trang thành các đoạn văn.
pub fn page_paragraphs(text: &str, repeated: &std::collections::HashSet<String>) -> Vec<String> {
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let flush = |cur: &mut String, out: &mut Vec<String>| {
        let p = cur.trim().to_string();
        if p.chars().count() > 1 {
            out.push(p);
        }
        cur.clear();
    };
    for (i, raw) in lines.iter().enumerate() {
        let line = raw.trim();
        let edge = i < 2 || i + 2 >= lines.len();
        if edge && (is_page_furniture(line) || repeated.contains(&line.to_lowercase())) {
            continue;
        }
        if line.is_empty() {
            flush(&mut cur, &mut out);
            continue;
        }
        if !cur.is_empty() {
            // Nối dòng bị ngắt: gạch nối cuối dòng thì bỏ gạch, còn lại thêm khoảng trắng.
            if cur.ends_with('-') && line.chars().next().is_some_and(|c| c.is_lowercase()) {
                cur.pop();
            } else {
                cur.push(' ');
            }
        }
        cur.push_str(line);
        // Dòng kết thúc bằng dấu câu và dòng sau bắt đầu đoạn mới (thụt đầu dòng đã mất khi trích)
        // thì dựa vào dòng trống là chính; ở đây chỉ ngắt khi đoạn đã dài và dòng ngắn bất thường.
        if line.chars().count() < 45 && line.ends_with(['.', '!', '?', '…', '"', '”']) && cur.chars().count() > 220 {
            flush(&mut cur, &mut out);
        }
    }
    flush(&mut cur, &mut out);
    out
}

fn chapter_heading(p: &str) -> Option<String> {
    let t = p.trim();
    if t.chars().count() > 90 {
        return None;
    }
    let lower = t.to_lowercase();
    for kw in ["chương ", "chapter ", "phần ", "part ", "hồi ", "quyển "] {
        if lower.starts_with(kw) {
            return Some(t.to_string());
        }
    }
    None
}

/// Chuyển PDF thành EPUB cạnh file gốc từ chữ từng trang đã trích (pdf.js phía giao diện
/// trích vì font subset của calibre làm các thư viện Rust trích rỗng). Không ghi đè bản
/// có sẵn trừ khi `overwrite`.
pub fn convert_from_pages(
    pdf: &Path,
    texts: Vec<String>,
    title: &str,
    author: &str,
    overwrite: bool,
) -> Result<ConvertReport> {
    let page_nums: Vec<u32> = (1..=texts.len() as u32).collect();
    if page_nums.is_empty() {
        return Err(Error::msg("PDF không có trang nào"));
    }
    let total_chars: usize = texts.iter().map(|t| t.chars().filter(|c| !c.is_whitespace()).count()).sum();
    // PDF scan: gần như không có chữ so với số trang.
    if total_chars < page_nums.len() * 40 {
        return Err(Error::msg(
            "PDF scan ảnh, chưa chuyển được (không có lớp chữ). OCR sẽ làm ở bản sau.",
        ));
    }
    // Header/footer lặp: dòng đầu/cuối xuất hiện ở >30% số trang.
    let mut freq: HashMap<String, usize> = HashMap::new();
    for t in &texts {
        let lines: Vec<&str> = t.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        for l in lines.iter().take(2).chain(lines.iter().rev().take(2)) {
            *freq.entry(l.to_lowercase()).or_default() += 1;
        }
    }
    let repeated: std::collections::HashSet<String> = freq
        .into_iter()
        .filter(|(l, c)| *c > page_nums.len() / 3 && l.chars().count() < 90)
        .map(|(l, _)| l)
        .collect();

    // Gom thành chương: (tiêu đề, các đoạn).
    let mut chapters: Vec<(String, Vec<String>)> = vec![(title.to_string(), Vec::new())];
    for t in texts.iter() {
        for p in page_paragraphs(t, &repeated) {
            if let Some(h) = chapter_heading(&p) {
                if chapters.last().unwrap().1.len() > 2 {
                    chapters.push((h, Vec::new()));
                    continue;
                }
            }
            chapters.last_mut().unwrap().1.push(p);
        }
    }
    chapters.retain(|(_, ps)| !ps.is_empty());
    // PDF không có tiêu đề chương trong lớp chữ (tiêu đề dạng ảnh): chia phần theo đoạn
    // để mục lục vẫn nhảy được, mỗi phần khoảng 60 đoạn văn.
    if chapters.len() == 1 && chapters[0].1.len() > 120 {
        let paras = std::mem::take(&mut chapters[0].1);
        let title0 = chapters[0].0.clone();
        chapters = paras
            .chunks(60)
            .enumerate()
            .map(|(i, c)| (format!("{title0} — Phần {}", i + 1), c.to_vec()))
            .collect();
    }
    if chapters.is_empty() {
        return Err(Error::msg("PDF scan ảnh, chưa chuyển được (không trích được đoạn văn nào)."));
    }

    let out_path: PathBuf = pdf.with_extension("epub");
    if out_path.exists() && !overwrite {
        return Err(Error::msg(format!(
            "Đã có bản EPUB cạnh file gốc: {}",
            out_path.file_name().unwrap_or_default().to_string_lossy()
        )));
    }
    write_epub(&out_path, title, author, &chapters)?;
    Ok(ConvertReport {
        epub_path: out_path.to_string_lossy().into_owned(),
        pages: page_nums.len(),
        chapters: chapters.len(),
        chars: total_chars,
    })
}

fn write_epub(path: &Path, title: &str, author: &str, chapters: &[(String, Vec<String>)]) -> Result<()> {
    let tmp = path.with_extension("epub.tmp");
    let file = std::fs::File::create(&tmp)?;
    let mut zip = zip::ZipWriter::new(file);
    let stored = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let deflated = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    zip.start_file("mimetype", stored)?;
    zip.write_all(b"application/epub+zip")?;
    zip.start_file("META-INF/container.xml", deflated)?;
    zip.write_all(br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>"#)?;
    zip.start_file("OEBPS/style.css", deflated)?;
    zip.write_all(b"body{font-family:serif;line-height:1.6;margin:5%}h1{font-size:1.4em;text-align:center;margin:1.2em 0}p{text-indent:1.2em;margin:0 0 .4em;text-align:justify}")?;

    let mut manifest = String::new();
    let mut spine = String::new();
    let mut nav = String::new();
    for (i, (h, _)) in chapters.iter().enumerate() {
        manifest.push_str(&format!(
            "<item id=\"ch{i}\" href=\"ch{i}.xhtml\" media-type=\"application/xhtml+xml\"/>"
        ));
        spine.push_str(&format!("<itemref idref=\"ch{i}\"/>"));
        nav.push_str(&format!("<li><a href=\"ch{i}.xhtml\">{}</a></li>", esc(h)));
    }
    let uid = format!("urn:my-librarian:{}-{}", title.chars().filter(|c| c.is_alphanumeric()).take(40).collect::<String>(), chapters.len());
    zip.start_file("OEBPS/content.opf", deflated)?;
    zip.write_all(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="bookid">{uid}</dc:identifier>
<dc:title>{}</dc:title>
<dc:creator>{}</dc:creator>
<dc:language>vi</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
</metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="css" href="style.css" media-type="text/css"/>{manifest}</manifest>
<spine>{spine}</spine>
</package>"#,
        esc(title),
        esc(author)
    ).as_bytes())?;
    zip.start_file("OEBPS/nav.xhtml", deflated)?;
    zip.write_all(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>{}</title></head>
<body><nav epub:type="toc"><h1>Mục lục</h1><ol>{nav}</ol></nav></body></html>"#,
        esc(title)
    ).as_bytes())?;
    for (i, (h, paras)) in chapters.iter().enumerate() {
        zip.start_file(format!("OEBPS/ch{i}.xhtml"), deflated)?;
        let mut body = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>{}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body><h1>{}</h1>"#,
            esc(h),
            esc(h)
        );
        for p in paras {
            body.push_str(&format!("<p>{}</p>", esc(p)));
        }
        body.push_str("</body></html>");
        zip.write_all(body.as_bytes())?;
    }
    zip.finish()?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn furniture_and_paragraphs() {
        assert!(is_page_furniture(" 42 "));
        assert!(is_page_furniture("- 7 -"));
        assert!(!is_page_furniture("Chương 7"));
        let repeated = ["harry potter".to_string()].into_iter().collect();
        let ps = page_paragraphs(
            "Harry Potter\nĐoạn một bị ngắt-\ndòng ở đây và tiếp tục.\n\nĐoạn hai.\n12",
            &repeated,
        );
        assert_eq!(ps.len(), 2);
        assert!(ps[0].contains("ngắtdòng"), "{}", ps[0]);
        assert_eq!(chapter_heading("Chương 3: Hẻm Xéo").as_deref(), Some("Chương 3: Hẻm Xéo"));
        assert!(chapter_heading("Một đoạn văn dài bình thường không phải tiêu đề chương đâu nhé bạn ơi thật đấy").is_none());
    }
}

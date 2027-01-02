//! Format-aware bit-exact unwrappers in pure Rust:
//! - PDF FlateDecode streams
//! - ZIP / DOCX / XLSX / PPTX / ODT / APK / JAR DEFLATE entries
//! - PNG IDAT scanline streams
//! - PE / ELF executable BCJ filter

use std::io::{Read, Write};

use flate2::read::{DeflateDecoder, ZlibDecoder};
use flate2::write::{DeflateEncoder, ZlibEncoder};
use flate2::Compression;

use crate::bcj::{rewrap_binary_bcj, unwrap_binary_bcj, WRAP_BINARY_BCJ, WRAP_RAW};

pub const WRAP_PDF_FLATE: u8 = 1;
pub const WRAP_ZIP_CONTAINER: u8 = 2;
pub const WRAP_PNG_IDAT: u8 = 3;

pub fn zlib_decompress(data: &[u8]) -> Option<Vec<u8>> {
    let mut dec = ZlibDecoder::new(data);
    let mut out = Vec::new();
    dec.read_to_end(&mut out).ok()?;
    Some(out)
}

pub fn zlib_compress(data: &[u8], level: u32) -> Option<Vec<u8>> {
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::new(level));
    enc.write_all(data).ok()?;
    enc.finish().ok()
}

pub fn lzma_compress_bytes(data: &[u8]) -> Option<Vec<u8>> {
    let mut reader = std::io::BufReader::new(data);
    let mut out = Vec::new();
    lzma_rs::lzma_compress(&mut reader, &mut out).ok()?;
    Some(out)
}

pub fn lzma_decompress_bytes(data: &[u8]) -> Option<Vec<u8>> {
    let mut reader = std::io::BufReader::new(data);
    let mut out = Vec::new();
    lzma_rs::lzma_decompress(&mut reader, &mut out).ok()?;
    Some(out)
}

fn raw_deflate_decompress(data: &[u8]) -> Option<Vec<u8>> {
    let mut dec = DeflateDecoder::new(data);
    let mut out = Vec::new();
    dec.read_to_end(&mut out).ok()?;
    Some(out)
}

fn raw_deflate_compress(data: &[u8], level: u32) -> Option<Vec<u8>> {
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::new(level));
    enc.write_all(data).ok()?;
    enc.finish().ok()
}

fn find_zlib_level(raw: &[u8], orig_comp: &[u8]) -> Option<u8> {
    if raw.len() > 4 * 1024 * 1024 {
        return None;
    }
    // Check zlib FLEVEL hint (bits 6-7 of byte 1) first to avoid extra passes
    let flevel = if orig_comp.len() >= 2 { (orig_comp[1] >> 6) & 0x03 } else { 2 };
    let primary: &[u32] = match flevel {
        3 => &[9],
        2 => &[6],
        _ => &[6, 9],
    };
    for &level in primary {
        if let Some(c) = zlib_compress(raw, level) {
            if c == orig_comp {
                return Some(level as u8);
            }
        }
    }
    None
}

fn find_raw_deflate_level(raw: &[u8], orig_comp: &[u8]) -> Option<u8> {
    for level in [6u32, 9, 1] {
        if let Some(c) = raw_deflate_compress(raw, level) {
            if c == orig_comp {
                return Some(level as u8);
            }
        }
    }
    None
}

fn find_subslice(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from + needle.len() > haystack.len() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|i| from + i)
}

pub fn unwrap_pdf(data: &[u8]) -> (u8, Vec<u8>, Vec<u8>) {
    if !data.starts_with(b"%PDF-") {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    }
    let mut segments: Vec<u8> = Vec::new();
    let mut records: Vec<(u8, u8, u64)> = Vec::new();
    let mut cursor = 0usize;
    let mut unwrapped_count = 0usize;
    let mut search_pos = 0usize;

    while let Some(s_idx) = find_subslice(data, b"stream", search_pos) {
        let mut body_start = s_idx + 6;
        if body_start < data.len() && data[body_start] == b'\r' {
            body_start += 1;
        }
        if body_start < data.len() && data[body_start] == b'\n' {
            body_start += 1;
        } else {
            search_pos = s_idx + 6;
            continue;
        }

        let Some(e_idx) = find_subslice(data, b"endstream", body_start) else {
            break;
        };
        let mut body_end = e_idx;
        if body_end > body_start && data[body_end - 1] == b'\n' {
            body_end -= 1;
            if body_end > body_start && data[body_end - 1] == b'\r' {
                body_end -= 1;
            }
        }

        let comp_body = &data[body_start..body_end];
        if comp_body.len() >= 16 && comp_body[0] == 0x78 {
            if let Some(raw_stream) = zlib_decompress(comp_body) {
                if let Some(level) = find_zlib_level(&raw_stream, comp_body) {
                    if body_start > cursor {
                        let prefix = &data[cursor..body_start];
                        segments.extend_from_slice(prefix);
                        records.push((0, 0, prefix.len() as u64));
                    }
                    segments.extend_from_slice(&raw_stream);
                    records.push((1, level, raw_stream.len() as u64));
                    cursor = body_end;
                    unwrapped_count += 1;
                }
            }
        }
        search_pos = e_idx + 9;
    }

    if unwrapped_count == 0 {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    }
    if cursor < data.len() {
        let tail = &data[cursor..];
        segments.extend_from_slice(tail);
        records.push((0, 0, tail.len() as u64));
    }

    let mut meta = Vec::with_capacity(4 + records.len() * 10);
    meta.extend_from_slice(&(records.len() as u32).to_le_bytes());
    for (is_comp, level, len) in records {
        meta.push(is_comp);
        meta.push(level);
        meta.extend_from_slice(&len.to_le_bytes());
    }
    (WRAP_PDF_FLATE, segments, meta)
}

pub fn rewrap_pdf(exposed: &[u8], meta: &[u8]) -> Result<Vec<u8>, &'static str> {
    if meta.len() < 4 {
        return Err("truncated PDF meta");
    }
    let count = u32::from_le_bytes(meta[0..4].try_into().unwrap()) as usize;
    if meta.len() < 4 + count * 10 {
        return Err("corrupt PDF meta");
    }
    let mut out = Vec::new();
    let mut exp_pos = 0usize;
    for i in 0..count {
        let p = 4 + i * 10;
        let is_comp = meta[p];
        let level = meta[p + 1] as u32;
        let len = u64::from_le_bytes(meta[p + 2..p + 10].try_into().unwrap()) as usize;
        if exp_pos + len > exposed.len() {
            return Err("PDF exposed out of bounds");
        }
        let chunk = &exposed[exp_pos..exp_pos + len];
        exp_pos += len;
        if is_comp == 1 {
            let comp = zlib_compress(chunk, level).ok_or("zlib recompress failed")?;
            out.extend_from_slice(&comp);
        } else {
            out.extend_from_slice(chunk);
        }
    }
    Ok(out)
}

pub fn unwrap_zip_container(data: &[u8]) -> (u8, Vec<u8>, Vec<u8>) {
    if !data.starts_with(b"PK\x03\x04") {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    }
    let mut segments: Vec<u8> = Vec::new();
    let mut records: Vec<(u8, u8, u64)> = Vec::new();
    let mut cursor = 0usize;
    let mut pos = 0usize;
    let mut unwrapped_count = 0usize;

    while pos + 30 <= data.len() && &data[pos..pos + 4] == b"PK\x03\x04" {
        let flags = u16::from_le_bytes([data[pos + 6], data[pos + 7]]);
        let method = u16::from_le_bytes([data[pos + 8], data[pos + 9]]);
        let comp_size = u32::from_le_bytes(data[pos + 18..pos + 22].try_into().unwrap()) as usize;
        let fname_len = u16::from_le_bytes([data[pos + 26], data[pos + 27]]) as usize;
        let extra_len = u16::from_le_bytes([data[pos + 28], data[pos + 29]]) as usize;

        let data_start = pos + 30 + fname_len + extra_len;
        let data_end = data_start + comp_size;
        if data_end > data.len() {
            return (WRAP_RAW, data.to_vec(), Vec::new());
        }

        if method == 8 && (flags & 0x08) == 0 && comp_size >= 16 {
            let comp_bytes = &data[data_start..data_end];
            if let Some(raw_entry) = raw_deflate_decompress(comp_bytes) {
                if let Some(level) = find_raw_deflate_level(&raw_entry, comp_bytes) {
                    if data_start > cursor {
                        let prefix = &data[cursor..data_start];
                        segments.extend_from_slice(prefix);
                        records.push((0, 0, prefix.len() as u64));
                    }
                    segments.extend_from_slice(&raw_entry);
                    records.push((1, level, raw_entry.len() as u64));
                    cursor = data_end;
                    unwrapped_count += 1;
                }
            }
        }
        pos = data_end;
    }

    if unwrapped_count == 0 {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    }
    if cursor < data.len() {
        let tail = &data[cursor..];
        segments.extend_from_slice(tail);
        records.push((0, 0, tail.len() as u64));
    }

    let mut meta = Vec::with_capacity(4 + records.len() * 10);
    meta.extend_from_slice(&(records.len() as u32).to_le_bytes());
    for (is_comp, level, len) in records {
        meta.push(is_comp);
        meta.push(level);
        meta.extend_from_slice(&len.to_le_bytes());
    }
    (WRAP_ZIP_CONTAINER, segments, meta)
}

pub fn rewrap_zip_container(exposed: &[u8], meta: &[u8]) -> Result<Vec<u8>, &'static str> {
    if meta.len() < 4 {
        return Err("truncated ZIP meta");
    }
    let count = u32::from_le_bytes(meta[0..4].try_into().unwrap()) as usize;
    if meta.len() < 4 + count * 10 {
        return Err("corrupt ZIP meta");
    }
    let mut out = Vec::new();
    let mut exp_pos = 0usize;
    for i in 0..count {
        let p = 4 + i * 10;
        let is_comp = meta[p];
        let level = meta[p + 1] as u32;
        let len = u64::from_le_bytes(meta[p + 2..p + 10].try_into().unwrap()) as usize;
        if exp_pos + len > exposed.len() {
            return Err("ZIP exposed out of bounds");
        }
        let chunk = &exposed[exp_pos..exp_pos + len];
        exp_pos += len;
        if is_comp == 1 {
            let comp = raw_deflate_compress(chunk, level).ok_or("deflate recompress failed")?;
            out.extend_from_slice(&comp);
        } else {
            out.extend_from_slice(chunk);
        }
    }
    Ok(out)
}

pub fn unwrap_png(data: &[u8]) -> (u8, Vec<u8>, Vec<u8>) {
    let sig = b"\x89PNG\r\n\x1a\n";
    if !data.starts_with(sig) {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    }
    let mut pos = 8usize;
    let mut idat_slices: Vec<(usize, usize)> = Vec::new();
    let mut idat_payload: Vec<u8> = Vec::new();

    while pos + 12 <= data.len() {
        let len = u32::from_be_bytes(data[pos..pos + 4].try_into().unwrap()) as usize;
        let ctype = &data[pos + 4..pos + 8];
        let start = pos + 8;
        let end = start + len;
        if end + 4 > data.len() {
            return (WRAP_RAW, data.to_vec(), Vec::new());
        }
        if ctype == b"IDAT" {
            idat_slices.push((start, end));
            idat_payload.extend_from_slice(&data[start..end]);
        }
        pos = end + 4;
    }

    if idat_slices.is_empty() {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    }
    let Some(raw_scanlines) = zlib_decompress(&idat_payload) else {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    };
    let Some(level) = find_zlib_level(&raw_scanlines, &idat_payload) else {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    };

    let mut exposed = Vec::new();
    let mut frame_lens: Vec<u64> = Vec::new();
    let mut cursor = 0usize;
    for (s_start, s_end) in &idat_slices {
        let prefix = &data[cursor..*s_start];
        exposed.extend_from_slice(prefix);
        frame_lens.push(prefix.len() as u64);
        frame_lens.push((*s_end - *s_start) as u64);
        cursor = *s_end;
    }
    let tail = &data[cursor..];
    exposed.extend_from_slice(tail);
    frame_lens.push(tail.len() as u64);
    exposed.extend_from_slice(&raw_scanlines);

    let mut meta = Vec::with_capacity(13 + frame_lens.len() * 8);
    meta.push(level);
    meta.extend_from_slice(&(raw_scanlines.len() as u64).to_le_bytes());
    meta.extend_from_slice(&(idat_slices.len() as u32).to_le_bytes());
    for fl in frame_lens {
        meta.extend_from_slice(&fl.to_le_bytes());
    }
    (WRAP_PNG_IDAT, exposed, meta)
}

pub fn rewrap_png(exposed: &[u8], meta: &[u8]) -> Result<Vec<u8>, &'static str> {
    if meta.len() < 13 {
        return Err("truncated PNG meta");
    }
    let level = meta[0] as u32;
    let raw_len = u64::from_le_bytes(meta[1..9].try_into().unwrap()) as usize;
    let idat_count = u32::from_le_bytes(meta[9..13].try_into().unwrap()) as usize;
    if meta.len() < 13 + (2 * idat_count + 1) * 8 || raw_len > exposed.len() {
        return Err("corrupt PNG meta");
    }
    let raw_scanlines = &exposed[exposed.len() - raw_len..];
    let comp = zlib_compress(raw_scanlines, level).ok_or("PNG zlib recompress failed")?;

    let mut out = Vec::new();
    let mut exp_pos = 0usize;
    let mut comp_pos = 0usize;
    for i in 0..idat_count {
        let p = 13 + i * 16;
        let prefix_len = u64::from_le_bytes(meta[p..p + 8].try_into().unwrap()) as usize;
        let idat_len = u64::from_le_bytes(meta[p + 8..p + 16].try_into().unwrap()) as usize;
        out.extend_from_slice(&exposed[exp_pos..exp_pos + prefix_len]);
        exp_pos += prefix_len;
        out.extend_from_slice(&comp[comp_pos..comp_pos + idat_len]);
        comp_pos += idat_len;
    }
    let tail_off = 13 + idat_count * 16;
    let tail_len = u64::from_le_bytes(meta[tail_off..tail_off + 8].try_into().unwrap()) as usize;
    out.extend_from_slice(&exposed[exp_pos..exp_pos + tail_len]);
    Ok(out)
}

pub fn unwrap_by_content(name: &str, data: &[u8]) -> (u8, Vec<u8>, Vec<u8>) {
    let lower = name.to_lowercase();
    if data.starts_with(b"%PDF-") || lower.ends_with(".pdf") {
        return unwrap_pdf(data);
    }
    if data.starts_with(b"PK\x03\x04")
        || lower.ends_with(".docx")
        || lower.ends_with(".xlsx")
        || lower.ends_with(".pptx")
        || lower.ends_with(".odt")
        || lower.ends_with(".zip")
        || lower.ends_with(".apk")
        || lower.ends_with(".jar")
    {
        return unwrap_zip_container(data);
    }
    if data.starts_with(b"\x89PNG\r\n\x1a\n") || lower.ends_with(".png") {
        return unwrap_png(data);
    }
    if data.starts_with(b"MZ") || data.starts_with(b"\x7fELF") || lower.ends_with(".exe") || lower.ends_with(".dll") || lower.ends_with(".so") {
        return unwrap_binary_bcj(data);
    }
    (WRAP_RAW, data.to_vec(), Vec::new())
}

pub fn rewrap_by_mode(wrap_mode: u8, exposed: &[u8], meta: &[u8]) -> Result<Vec<u8>, &'static str> {
    match wrap_mode {
        WRAP_RAW => Ok(exposed.to_vec()),
        WRAP_PDF_FLATE => rewrap_pdf(exposed, meta),
        WRAP_ZIP_CONTAINER => rewrap_zip_container(exposed, meta),
        WRAP_PNG_IDAT => rewrap_png(exposed, meta),
        WRAP_BINARY_BCJ => rewrap_binary_bcj(exposed, meta),
        _ => Err("unsupported wrap_mode"),
    }
}

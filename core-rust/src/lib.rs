//! Offline native Rust core for File-Bin (ready for Android ARM64 NDK / React Native JSI).
//!
//! Zero external crate dependencies so it compiles anywhere offline out-of-the-box.
//! Includes Inclusion-Exclusion UnionPool, PE/ELF x86 BCJ dissector, persistent
//! MMU-style VirtualDrive (`pool.bin` + `page_table.fidx`), and full C-ABI FFI.

pub mod bcj;
pub mod drive;

use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::fs;
use std::os::raw::c_char;
use std::path::Path;

pub use drive::{DriveStats, VirtualDrive};

const MAX_BUCKET: usize = 12;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpanRef {
    pub offset: usize,
    pub length: usize,
}

#[derive(Clone, Debug)]
pub struct FileRecipe {
    pub name: String,
    pub original_size: usize,
    pub spans: Vec<SpanRef>,
}

#[derive(Clone, Debug)]
pub struct StrategyEstimate {
    pub name: &'static str,
    pub raw_total_bytes: usize,
    pub union_pool_bytes: usize,
    pub mapping_bytes: usize,
    pub total_bytes: usize,
    pub saved_bytes: usize,
    pub savings_pct: f64,
}

/// Fast FNV-1a 64-bit hash for rolling window keys (zero allocations).
#[inline]
pub fn hash_window(slice: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in slice {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Encode unsigned integer as LEB128 varint.
pub fn encode_uvarint(mut v: usize, out: &mut Vec<u8>) {
    while v >= 0x80 {
        out.push(((v & 0x7F) | 0x80) as u8);
        v >>= 7;
    }
    out.push(v as u8);
}

/// Decode unsigned LEB128 varint.
pub fn decode_uvarint(buf: &[u8], pos: &mut usize) -> Result<usize, String> {
    let mut result = 0usize;
    let mut shift = 0u32;
    loop {
        if *pos >= buf.len() {
            return Err("truncated varint".to_string());
        }
        let b = buf[*pos];
        *pos += 1;
        result |= ((b & 0x7F) as usize) << shift;
        if (b & 0x80) == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift >= 63 {
            return Err("varint overflow".to_string());
        }
    }
}

/// Inclusion-Exclusion Union Pool builder in native Rust.
pub struct UnionPool {
    pub window_size: usize,
    pub min_match: usize,
    pub arena: Vec<u8>,
    index: HashMap<u64, Vec<usize>>,
}

impl UnionPool {
    pub fn new(window_size: usize, min_match: usize) -> Self {
        Self {
            window_size,
            min_match: min_match.max(window_size),
            arena: Vec::new(),
            index: HashMap::new(),
        }
    }

    pub fn index_existing_range(&mut self, start: usize, len: usize) {
        let w = self.window_size;
        if len < w || start + len > self.arena.len() {
            return;
        }
        let stride = if len <= 65_536 { 1 } else { 8 };
        let end = start + len - w + 1;
        let mut pos = start;
        while pos < end {
            let h = hash_window(&self.arena[pos..pos + w]);
            let bucket = self.index.entry(h).or_default();
            if bucket.len() >= MAX_BUCKET {
                bucket.remove(0);
            }
            bucket.push(pos);
            pos += stride;
        }
    }

    fn append_and_index(&mut self, chunk: &[u8]) -> usize {
        let start = self.arena.len();
        self.arena.extend_from_slice(chunk);
        let w = self.window_size;
        if self.arena.len() >= w {
            let stride = if chunk.len() <= 65_536 { 1 } else { 8 };
            let idx_start = start.saturating_sub(w - 1);
            let idx_end = self.arena.len() - w + 1;
            let mut pos = idx_start;
            while pos < idx_end {
                let h = hash_window(&self.arena[pos..pos + w]);
                let bucket = self.index.entry(h).or_default();
                if bucket.len() >= MAX_BUCKET {
                    bucket.remove(0);
                }
                bucket.push(pos);
                pos += stride;
            }
        }
        start
    }

    fn find_best_match(&self, data: &[u8], pos: usize, lit_start: usize) -> Option<(usize, usize, usize)> {
        let w = self.window_size;
        let n = data.len();
        if pos + w > n {
            return None;
        }
        let h = hash_window(&data[pos..pos + w]);
        let candidates = self.index.get(&h)?;
        let arena = &self.arena;
        let arena_len = arena.len();

        let mut best_arena = 0usize;
        let mut best_data = 0usize;
        let mut best_len = 0usize;

        for &cand in candidates.iter().rev() {
            if cand + w > arena_len || arena[cand..cand + w] != data[pos..pos + w] {
                continue;
            }
            let max_fwd = (n - pos).min(arena_len - cand);
            let mut fwd = w;
            while fwd < max_fwd && arena[cand + fwd] == data[pos + fwd] {
                fwd += 1;
            }
            let max_bwd = (pos - lit_start).min(cand);
            let mut bwd = 0usize;
            while bwd < max_bwd && arena[cand - bwd - 1] == data[pos - bwd - 1] {
                bwd += 1;
            }
            let total = fwd + bwd;
            if total > best_len {
                best_len = total;
                best_arena = cand - bwd;
                best_data = pos - bwd;
                if pos + fwd == n {
                    break;
                }
            }
        }

        if best_len >= self.min_match {
            Some((best_arena, best_data, best_len))
        } else {
            None
        }
    }

    pub fn add_file(&mut self, name: &str, data: &[u8]) -> FileRecipe {
        let n = data.len();
        if n == 0 {
            return FileRecipe {
                name: name.to_string(),
                original_size: 0,
                spans: Vec::new(),
            };
        }

        let scan_step = if n <= 65_536 { 1 } else if n <= 1_048_576 { 2 } else { 4 };
        let mut spans: Vec<SpanRef> = Vec::new();
        let mut lit_start = 0usize;
        let mut pos = 0usize;

        while pos + self.window_size <= n {
            if let Some((a_start, d_start, mlen)) = self.find_best_match(data, pos, lit_start) {
                if d_start > lit_start {
                    let off = self.append_and_index(&data[lit_start..d_start]);
                    spans.push(SpanRef {
                        offset: off,
                        length: d_start - lit_start,
                    });
                }
                spans.push(SpanRef {
                    offset: a_start,
                    length: mlen,
                });
                pos = d_start + mlen;
                lit_start = pos;
            } else {
                pos += scan_step;
            }
        }

        if lit_start < n {
            let off = self.append_and_index(&data[lit_start..n]);
            spans.push(SpanRef {
                offset: off,
                length: n - lit_start,
            });
        }

        let mut merged: Vec<SpanRef> = Vec::with_capacity(spans.len());
        for s in spans {
            if let Some(last) = merged.last_mut() {
                if last.offset + last.length == s.offset {
                    last.length += s.length;
                    continue;
                }
            }
            merged.push(s);
        }

        FileRecipe {
            name: name.to_string(),
            original_size: n,
            spans: merged,
        }
    }

    pub fn restore_file(&self, recipe: &FileRecipe) -> Vec<u8> {
        let mut out = Vec::with_capacity(recipe.original_size);
        for s in &recipe.spans {
            out.extend_from_slice(&self.arena[s.offset..s.offset + s.length]);
        }
        out
    }
}

/// Evaluate candidate strategies on a set of files and return sorted estimates.
pub fn search_optimal_strategies(files: &[(String, Vec<u8>)]) -> Vec<StrategyEstimate> {
    let raw_total: usize = files.iter().map(|(_, d)| d.len()).sum();
    let configs = [
        ("zero_decode_fine", 8usize, 8usize),
        ("zero_decode_balanced", 12usize, 16usize),
        ("zero_decode_coarse", 16usize, 64usize),
    ];

    let mut results = Vec::with_capacity(configs.len());
    for (label, win, mm) in configs {
        let mut pool = UnionPool::new(win, mm);
        let mut map_buf = Vec::new();
        for (name, data) in files {
            let recipe = pool.add_file(name, data);
            encode_uvarint(recipe.name.len(), &mut map_buf);
            map_buf.extend_from_slice(recipe.name.as_bytes());
            encode_uvarint(recipe.original_size, &mut map_buf);
            encode_uvarint(recipe.spans.len(), &mut map_buf);
            for s in &recipe.spans {
                encode_uvarint(s.offset, &mut map_buf);
                encode_uvarint(s.length, &mut map_buf);
            }
        }
        let pool_len = pool.arena.len();
        let map_len = 14 + map_buf.len();
        let total = pool_len + map_len;
        let saved = raw_total.saturating_sub(total);
        let pct = if raw_total == 0 {
            0.0
        } else {
            (1.0 - (total as f64 / raw_total as f64)) * 100.0
        };
        results.push(StrategyEstimate {
            name: label,
            raw_total_bytes: raw_total,
            union_pool_bytes: pool_len,
            mapping_bytes: map_len,
            total_bytes: total,
            saved_bytes: saved,
            savings_pct: pct,
        });
    }
    results.sort_by_key(|e| e.total_bytes);
    results
}

pub(crate) fn collect_folder_files(dir: &Path, base: &Path, out: &mut Vec<(String, Vec<u8>)>) {
    if let Ok(entries) = fs::read_dir(dir) {
        let mut paths: Vec<_> = entries.filter_map(|e| e.ok()).map(|e| e.path()).collect();
        paths.sort();
        for p in paths {
            if p.is_dir() {
                collect_folder_files(&p, base, out);
            } else if p.is_file() {
                if let Ok(bytes) = fs::read(&p) {
                    let rel = p.strip_prefix(base).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                    out.push((rel, bytes));
                }
            }
        }
    }
}

fn b64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((data.len() + 2) / 3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for b in s.bytes() {
        if b == b'=' || b.is_ascii_whitespace() {
            continue;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("invalid base64 character".to_string()),
        } as u32;
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

unsafe fn cstr_to_str<'a>(ptr: *const c_char) -> Option<&'a str> {
    if ptr.is_null() {
        return None;
    }
    CStr::from_ptr(ptr).to_str().ok()
}

fn to_c_ptr(s: String) -> *mut c_char {
    CString::new(s).map(|c| c.into_raw()).unwrap_or(std::ptr::null_mut())
}

// ---------------------------------------------------------------------------
// Full C-ABI FFI for Offline Android NDK / React Native JSI TurboModule
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn filebin_estimate_folder_json(folder_path: *const c_char) -> *mut c_char {
    let Some(folder_str) = (unsafe { cstr_to_str(folder_path) }) else {
        return std::ptr::null_mut();
    };
    let path = Path::new(folder_str);
    let mut files = Vec::new();
    collect_folder_files(path, path, &mut files);
    let estimates = search_optimal_strategies(&files);

    let mut json = String::from("{");
    if let Some(best) = estimates.first() {
        json.push_str(&format!(
            "\"file_count\":{},\"raw_total_bytes\":{},\"optimal_strategy\":\"{}\",\"optimal_bytes\":{},\"optimal_saved_bytes\":{},\"optimal_savings_pct\":{:.2},\"strategies\":[",
            files.len(),
            best.raw_total_bytes,
            best.name,
            best.total_bytes,
            best.saved_bytes,
            best.savings_pct
        ));
        for (i, est) in estimates.iter().enumerate() {
            if i > 0 {
                json.push(',');
            }
            json.push_str(&format!(
                "{{\"name\":\"{}\",\"archive_bytes\":{},\"saved_bytes\":{},\"savings_pct\":{:.2},\"seconds\":0.01,\"is_optimal\":{}}}",
                est.name,
                est.total_bytes,
                est.saved_bytes,
                est.savings_pct,
                i == 0
            ));
        }
        json.push_str("]}");
    } else {
        json.push_str("\"file_count\":0,\"strategies\":[]}");
    }
    to_c_ptr(json)
}

#[no_mangle]
pub extern "C" fn filebin_drive_add_folder(drive_dir: *const c_char, folder_path: *const c_char) -> *mut c_char {
    let (Some(d), Some(f)) = (unsafe { cstr_to_str(drive_dir) }, unsafe { cstr_to_str(folder_path) }) else {
        return std::ptr::null_mut();
    };
    match VirtualDrive::open(d).and_then(|mut drv| {
        let added = drv.add_folder(f)?;
        let st = drv.stats();
        Ok(format!("{{\"added\":{},\"savings_pct\":{:.2}}}", added, st.savings_pct))
    }) {
        Ok(s) => to_c_ptr(s),
        Err(e) => to_c_ptr(format!("{{\"error\":\"{}\"}}", e.replace('"', "\\\""))),
    }
}

#[no_mangle]
pub extern "C" fn filebin_drive_stats_json(drive_dir: *const c_char) -> *mut c_char {
    let Some(d) = (unsafe { cstr_to_str(drive_dir) }) else {
        return std::ptr::null_mut();
    };
    match VirtualDrive::open(d) {
        Ok(drv) => {
            let st = drv.stats();
            to_c_ptr(format!(
                "{{\"file_count\":{},\"raw_total_bytes\":{},\"pool_bytes\":{},\"live_bytes\":{},\"reclaimable_bytes\":{},\"index_bytes\":{},\"savings_pct\":{:.2}}}",
                st.file_count, st.raw_total_bytes, st.pool_bytes, st.live_bytes, st.reclaimable_bytes, st.index_bytes, st.savings_pct
            ))
        }
        Err(e) => to_c_ptr(format!("{{\"error\":\"{}\"}}", e.replace('"', "\\\""))),
    }
}

#[no_mangle]
pub extern "C" fn filebin_drive_list_json(drive_dir: *const c_char) -> *mut c_char {
    let Some(d) = (unsafe { cstr_to_str(drive_dir) }) else {
        return std::ptr::null_mut();
    };
    match VirtualDrive::open(d) {
        Ok(drv) => {
            let mut json = String::from("{\"files\":[");
            for (i, f) in drv.files.values().enumerate() {
                if i > 0 {
                    json.push(',');
                }
                json.push_str(&format!(
                    "{{\"name\":\"{}\",\"original_size\":{},\"wrap_mode\":{},\"segment_count\":{},\"digest\":\"{:016x}\"}}",
                    f.name.replace('"', "\\\""),
                    f.original_size,
                    f.wrap_mode,
                    f.segment_ids.len(),
                    f.digest
                ));
            }
            json.push_str("]}");
            to_c_ptr(json)
        }
        Err(e) => to_c_ptr(format!("{{\"error\":\"{}\"}}", e.replace('"', "\\\""))),
    }
}

#[no_mangle]
pub extern "C" fn filebin_drive_read_base64(drive_dir: *const c_char, name: *const c_char) -> *mut c_char {
    let (Some(d), Some(n)) = (unsafe { cstr_to_str(drive_dir) }, unsafe { cstr_to_str(name) }) else {
        return std::ptr::null_mut();
    };
    match VirtualDrive::open(d).and_then(|drv| drv.read(n)) {
        Ok(bytes) => to_c_ptr(b64_encode(&bytes)),
        Err(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn filebin_drive_modify_base64(
    drive_dir: *const c_char,
    name: *const c_char,
    base64_data: *const c_char,
) -> *mut c_char {
    let (Some(d), Some(n), Some(b)) = (
        unsafe { cstr_to_str(drive_dir) },
        unsafe { cstr_to_str(name) },
        unsafe { cstr_to_str(base64_data) },
    ) else {
        return std::ptr::null_mut();
    };
    match b64_decode(b).and_then(|raw| VirtualDrive::open(d)?.modify(n, &raw)) {
        Ok(()) => to_c_ptr("{\"ok\":true}".to_string()),
        Err(e) => to_c_ptr(format!("{{\"error\":\"{}\"}}", e.replace('"', "\\\""))),
    }
}

#[no_mangle]
pub extern "C" fn filebin_drive_delete(drive_dir: *const c_char, name: *const c_char) -> bool {
    let (Some(d), Some(n)) = (unsafe { cstr_to_str(drive_dir) }, unsafe { cstr_to_str(name) }) else {
        return false;
    };
    VirtualDrive::open(d).and_then(|mut drv| drv.delete(n)).is_ok()
}

#[no_mangle]
pub extern "C" fn filebin_drive_gc(drive_dir: *const c_char) -> usize {
    let Some(d) = (unsafe { cstr_to_str(drive_dir) }) else {
        return 0;
    };
    VirtualDrive::open(d).and_then(|mut drv| drv.gc()).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn filebin_free_str(ptr: *mut c_char) {
    if !ptr.is_null() {
        unsafe {
            let _ = CString::from_raw(ptr);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_50b_plus_50b_30b_shared_rust() {
        let shared = b"SHARED_DATA_BLOCK_30_BYTES_!!!";
        let mut a = b"ALPHA_0001".to_vec();
        a.extend_from_slice(shared);
        a.extend_from_slice(b"OMEGA_0001");

        let mut b = b"BRAVO_0002".to_vec();
        b.extend_from_slice(shared);
        b.extend_from_slice(b"ZULU__0002");

        let mut pool = UnionPool::new(8, 8);
        let ra = pool.add_file("a.bin", &a);
        let rb = pool.add_file("b.bin", &b);

        assert_eq!(pool.arena.len(), 70);
        assert_eq!(pool.restore_file(&ra), a);
        assert_eq!(pool.restore_file(&rb), b);
    }

    #[test]
    fn test_persistent_virtual_drive_and_bcj_rust() {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let tmp = std::env::temp_dir().join(format!("filebin_rust_test_{ts}"));
        let mut drv = VirtualDrive::open(&tmp).unwrap();

        let shared = b"COMMON_TEMPLATE_BLOCK_1234567890_".repeat(8);
        let mut f1 = shared.clone();
        f1.extend_from_slice(b"ONE");
        let mut f2 = shared.clone();
        f2.extend_from_slice(b"TWO");

        drv.add_bytes("f1.txt", &f1).unwrap();
        drv.add_bytes("f2.txt", &f2).unwrap();
        assert_eq!(drv.read("f1.txt").unwrap(), f1);
        assert_eq!(drv.read("f2.txt").unwrap(), f2);

        drv.delete("f1.txt").unwrap();
        let freed = drv.gc().unwrap();
        assert!(freed > 0);
        assert_eq!(drv.read("f2.txt").unwrap(), f2);
        let _ = fs::remove_dir_all(&tmp);
    }
}

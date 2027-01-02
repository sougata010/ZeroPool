//! Persistent MMU-style VirtualDrive in native Rust (`pool.bin` + `page_table.fidx`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use crate::unwrap::{
    lzma_compress_bytes, lzma_decompress_bytes, rewrap_by_mode, unwrap_by_content, zlib_compress, zlib_decompress,
};
use crate::{decode_uvarint, encode_uvarint, hash_window, UnionPool};

const DRIVE_DATA_FILE: &str = "pool.bin";
const DRIVE_INDEX_FILE: &str = "page_table.fidx";
const FIDX_MAGIC: &[u8; 4] = b"RFX2";

pub const CODEC_RAW: u8 = 0;
pub const CODEC_ZLIB: u8 = 1;
pub const CODEC_LZMA: u8 = 2;

fn is_likely_incompressible(data: &[u8]) -> bool {
    if data.len() < 4096 {
        return false;
    }
    let sample = &data[..2048];
    let mut seen = [0u16; 256];
    let mut distinct = 0usize;
    for &b in sample {
        if seen[b as usize] == 0 {
            distinct += 1;
        }
        seen[b as usize] += 1;
    }
    // Nearly uniform byte distribution across all 256 values -> high entropy (video/jpg/encrypted)
    distinct >= 250 && seen.iter().all(|&c| c <= 24)
}

#[derive(Clone, Debug)]
pub struct SegmentEntry {
    pub seg_id: usize,
    pub offset: usize,
    pub length: usize,
    pub refcount: usize,
    pub codec: u8,
}

#[derive(Clone, Debug)]
pub struct DriveFileEntry {
    pub name: String,
    pub original_size: usize,
    pub digest: u64,
    pub wrap_mode: u8,
    pub wrap_meta: Vec<u8>,
    pub segment_ids: Vec<usize>,
}

#[derive(Clone, Debug)]
pub struct DriveStats {
    pub file_count: usize,
    pub raw_total_bytes: usize,
    pub pool_bytes: usize,
    pub live_bytes: usize,
    pub reclaimable_bytes: usize,
    pub index_bytes: usize,
    pub savings_pct: f64,
}

fn fnv1a_64(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn shingle_sketch(data: &[u8], k: usize, max_features: usize) -> HashSet<u64> {
    let n = data.len();
    let mut set = HashSet::new();
    if n < k {
        if !data.is_empty() {
            set.insert(fnv1a_64(data));
        }
        return set;
    }
    let stride = ((n - k) / max_features).max(1);
    let mut pos = 0usize;
    while pos + k <= n && set.len() < max_features {
        set.insert(hash_window(&data[pos..pos + k]));
        pos += stride;
    }
    set
}

pub fn cluster_files_by_similarity(files: Vec<(String, Vec<u8>)>) -> Vec<(String, Vec<u8>)> {
    if files.len() <= 2 {
        return files;
    }
    let sketches: Vec<HashSet<u64>> = files.iter().map(|(_, d)| shingle_sketch(d, 8, 32)).collect();
    let start_idx = (0..files.len())
        .max_by_key(|&i| files[i].1.len())
        .unwrap_or(0);

    let mut visited = vec![false; files.len()];
    let mut order = Vec::with_capacity(files.len());
    visited[start_idx] = true;
    order.push(start_idx);
    let mut pool_sketch = sketches[start_idx].clone();

    for _ in 1..files.len() {
        let mut best_idx = 0usize;
        let mut best_overlap = 0usize;
        let mut found = false;
        for i in 0..files.len() {
            if visited[i] {
                continue;
            }
            let overlap = sketches[i].intersection(&pool_sketch).count();
            if !found || overlap > best_overlap {
                best_idx = i;
                best_overlap = overlap;
                found = true;
            }
        }
        visited[best_idx] = true;
        order.push(best_idx);
        pool_sketch.extend(&sketches[best_idx]);
    }

    let mut opt_files: Vec<Option<(String, Vec<u8>)>> = files.into_iter().map(Some).collect();
    order.into_iter().filter_map(|i| opt_files[i].take()).collect()
}

pub struct VirtualDrive {
    pub root: PathBuf,
    pub pool_path: PathBuf,
    pub index_path: PathBuf,
    pub segments: BTreeMap<usize, SegmentEntry>,
    pub files: BTreeMap<String, DriveFileEntry>,
    next_seg_id: usize,
}

impl VirtualDrive {
    pub fn open<P: AsRef<Path>>(drive_dir: P) -> Result<Self, String> {
        let root = drive_dir.as_ref().to_path_buf();
        let pool_path = root.join(DRIVE_DATA_FILE);
        let index_path = root.join(DRIVE_INDEX_FILE);

        let mut drv = Self {
            root,
            pool_path,
            index_path,
            segments: BTreeMap::new(),
            files: BTreeMap::new(),
            next_seg_id: 1,
        };

        if drv.index_path.exists() && drv.pool_path.exists() {
            drv.load()?;
        } else {
            fs::create_dir_all(&drv.root).map_err(|e| e.to_string())?;
            fs::write(&drv.pool_path, &[]).map_err(|e| e.to_string())?;
            drv.save()?;
        }
        Ok(drv)
    }

    fn load(&mut self) -> Result<(), String> {
        let raw_file = fs::read(&self.index_path).map_err(|e| e.to_string())?;
        if raw_file.len() < 4 || &raw_file[0..4] != FIDX_MAGIC {
            return Err("invalid page_table.fidx magic".to_string());
        }
        let buf = if raw_file.len() > 4 && raw_file[4] == 1 {
            zlib_decompress(&raw_file[5..]).unwrap_or_else(|| raw_file[4..].to_vec())
        } else if raw_file.len() > 4 && raw_file[4] == 0 {
            raw_file[5..].to_vec()
        } else {
            raw_file[4..].to_vec()
        };
        let mut pos = 0usize;
        self.next_seg_id = decode_uvarint(&buf, &mut pos)?;
        let seg_count = decode_uvarint(&buf, &mut pos)?;
        self.segments.clear();
        let mut prev_sid = 0usize;
        for _ in 0..seg_count {
            let delta = decode_uvarint(&buf, &mut pos)?;
            let sid = prev_sid + delta;
            prev_sid = sid;
            let offset = decode_uvarint(&buf, &mut pos)?;
            let length = decode_uvarint(&buf, &mut pos)?;
            let refcount = decode_uvarint(&buf, &mut pos)?;
            let codec = *buf.get(pos).ok_or_else(|| "truncated codec".to_string())?;
            pos += 1;
            self.segments.insert(
                sid,
                SegmentEntry {
                    seg_id: sid,
                    offset,
                    length,
                    refcount,
                    codec,
                },
            );
        }

        let file_count = decode_uvarint(&buf, &mut pos)?;
        self.files.clear();
        for _ in 0..file_count {
            let nlen = decode_uvarint(&buf, &mut pos)?;
            if pos + nlen + 8 + 1 > buf.len() {
                return Err("truncated file entry in page_table.fidx".to_string());
            }
            let name = String::from_utf8(buf[pos..pos + nlen].to_vec()).map_err(|e| e.to_string())?;
            pos += nlen;
            let original_size = decode_uvarint(&buf, &mut pos)?;
            let digest = u64::from_le_bytes(buf[pos..pos + 8].try_into().unwrap());
            pos += 8;
            let wrap_mode = buf[pos];
            pos += 1;
            let mlen = decode_uvarint(&buf, &mut pos)?;
            if pos + mlen > buf.len() {
                return Err("truncated wrap_meta".to_string());
            }
            let wrap_meta = buf[pos..pos + mlen].to_vec();
            pos += mlen;
            let scount = decode_uvarint(&buf, &mut pos)?;
            let mut segment_ids = Vec::with_capacity(scount);
            for _ in 0..scount {
                segment_ids.push(decode_uvarint(&buf, &mut pos)?);
            }
            self.files.insert(
                name.clone(),
                DriveFileEntry {
                    name,
                    original_size,
                    digest,
                    wrap_mode,
                    wrap_meta,
                    segment_ids,
                },
            );
        }
        Ok(())
    }

    fn save(&self) -> Result<(), String> {
        let mut out = Vec::new();
        out.extend_from_slice(FIDX_MAGIC);
        encode_uvarint(self.next_seg_id, &mut out);
        encode_uvarint(self.segments.len(), &mut out);
        let mut prev_sid = 0usize;
        for seg in self.segments.values() {
            encode_uvarint(seg.seg_id - prev_sid, &mut out);
            prev_sid = seg.seg_id;
            encode_uvarint(seg.offset, &mut out);
            encode_uvarint(seg.length, &mut out);
            encode_uvarint(seg.refcount, &mut out);
            out.push(seg.codec);
        }
        encode_uvarint(self.files.len(), &mut out);
        for f in self.files.values() {
            encode_uvarint(f.name.len(), &mut out);
            out.extend_from_slice(f.name.as_bytes());
            encode_uvarint(f.original_size, &mut out);
            out.extend_from_slice(&f.digest.to_le_bytes());
            out.push(f.wrap_mode);
            encode_uvarint(f.wrap_meta.len(), &mut out);
            out.extend_from_slice(&f.wrap_meta);
            encode_uvarint(f.segment_ids.len(), &mut out);
            for &sid in &f.segment_ids {
                encode_uvarint(sid, &mut out);
            }
        }
        let mut final_file = Vec::with_capacity(out.len() + 1);
        final_file.extend_from_slice(FIDX_MAGIC);
        let body = &out[4..];
        if let Some(comp) = zlib_compress(body, 9) {
            if comp.len() < body.len() {
                final_file.push(1);
                final_file.extend_from_slice(&comp);
                return fs::write(&self.index_path, &final_file).map_err(|e| e.to_string());
            }
        }
        final_file.push(0);
        final_file.extend_from_slice(body);
        fs::write(&self.index_path, &final_file).map_err(|e| e.to_string())
    }

    fn build_matcher(&self, pool_bytes: &[u8]) -> (UnionPool, HashMap<(usize, usize), usize>) {
        let mut pool = UnionPool::new(8, 16);
        let mut span_to_seg = HashMap::new();
        let all_raw = self.segments.values().filter(|s| s.refcount > 0).all(|s| s.codec == CODEC_RAW);
        // Index up to the most recent 24 MB of segments so batch appends stay O(1) instead of O(N^2)
        const MAX_MATCHER_ARENA: usize = 24 * 1024 * 1024;
        if all_raw {
            let start_off = pool_bytes.len().saturating_sub(MAX_MATCHER_ARENA);
            pool.arena = pool_bytes[start_off..].to_vec();
            for seg in self.segments.values() {
                if seg.refcount > 0 && seg.offset >= start_off {
                    let adj_off = seg.offset - start_off;
                    span_to_seg.insert((adj_off, seg.length), seg.seg_id);
                    pool.index_existing_range(adj_off, seg.length);
                }
            }
        } else {
            let live_segs: Vec<&SegmentEntry> = self.segments.values().filter(|s| s.refcount > 0).collect();
            let mut chosen = Vec::new();
            let mut approx = 0usize;
            for &seg in live_segs.iter().rev() {
                if approx + seg.length > MAX_MATCHER_ARENA {
                    break;
                }
                approx += seg.length;
                chosen.push(seg);
            }
            for seg in chosen.into_iter().rev() {
                if seg.offset + seg.length <= pool_bytes.len() {
                    let slice = &pool_bytes[seg.offset..seg.offset + seg.length];
                    let raw = if seg.codec == CODEC_LZMA {
                        lzma_decompress_bytes(slice).unwrap_or_else(|| slice.to_vec())
                    } else if seg.codec == CODEC_ZLIB {
                        zlib_decompress(slice).unwrap_or_else(|| slice.to_vec())
                    } else {
                        slice.to_vec()
                    };
                    let raw_off = pool.arena.len();
                    let raw_len = raw.len();
                    pool.arena.extend_from_slice(&raw);
                    span_to_seg.insert((raw_off, raw_len), seg.seg_id);
                    pool.index_existing_range(raw_off, raw_len);
                }
            }
        }
        (pool, span_to_seg)
    }

    fn add_into(
        &mut self,
        name: &str,
        data: &[u8],
        pool: &mut UnionPool,
        span_to_seg: &mut HashMap<(usize, usize), usize>,
        universal: bool,
        pending_pool: &mut Option<Vec<u8>>,
        base_pool_off: usize,
    ) {
        let (wrap_mode, exposed, wrap_meta) = unwrap_by_content(name, data);

        let recipe = pool.add_file(name, &exposed);
        let mut seg_ids = Vec::with_capacity(recipe.spans.len());
        for s in recipe.spans {
            let key = (s.offset, s.length);
            if let Some(&existing_id) = span_to_seg.get(&key) {
                if let Some(seg) = self.segments.get_mut(&existing_id) {
                    seg.refcount += 1;
                    seg_ids.push(existing_id);
                    continue;
                }
            }
            let sid = self.next_seg_id;
            self.next_seg_id += 1;

            let (phys_off, phys_len, codec) = if universal {
                if let Some(ref mut pend) = pending_pool {
                    let raw_slice = &pool.arena[s.offset..s.offset + s.length];
                    if raw_slice.len() >= 128 && raw_slice.len() <= 8 * 1024 * 1024 && !is_likely_incompressible(raw_slice) {
                        if let Some(comp) = lzma_compress_bytes(raw_slice) {
                            if comp.len() < raw_slice.len() {
                                let off = base_pool_off + pend.len();
                                let len = comp.len();
                                pend.extend_from_slice(&comp);
                                (off, len, CODEC_LZMA)
                            } else {
                                let off = base_pool_off + pend.len();
                                pend.extend_from_slice(raw_slice);
                                (off, raw_slice.len(), CODEC_RAW)
                            }
                        } else {
                            let off = base_pool_off + pend.len();
                            pend.extend_from_slice(raw_slice);
                            (off, raw_slice.len(), CODEC_RAW)
                        }
                    } else {
                        let off = base_pool_off + pend.len();
                        pend.extend_from_slice(raw_slice);
                        (off, raw_slice.len(), CODEC_RAW)
                    }
                } else {
                    (s.offset, s.length, CODEC_RAW)
                }
            } else {
                (s.offset, s.length, CODEC_RAW)
            };

            self.segments.insert(
                sid,
                SegmentEntry {
                    seg_id: sid,
                    offset: phys_off,
                    length: phys_len,
                    refcount: 1,
                    codec,
                },
            );
            span_to_seg.insert(key, sid);
            seg_ids.push(sid);
        }

        self.files.insert(
            name.to_string(),
            DriveFileEntry {
                name: name.to_string(),
                original_size: data.len(),
                digest: fnv1a_64(data),
                wrap_mode,
                wrap_meta,
                segment_ids: seg_ids,
            },
        );
    }

    pub fn add_bytes(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
        if self.files.contains_key(name) {
            self.delete(name)?;
        }
        let pool_bytes = fs::read(&self.pool_path).map_err(|e| e.to_string())?;
        let old_len = pool_bytes.len();
        let (mut pool, mut span_to_seg) = self.build_matcher(&pool_bytes);
        let mut no_pend = None;
        self.add_into(name, data, &mut pool, &mut span_to_seg, false, &mut no_pend, old_len);
        if pool.arena.len() > old_len {
            let mut f = OpenOptions::new()
                .append(true)
                .open(&self.pool_path)
                .map_err(|e| e.to_string())?;
            f.write_all(&pool.arena[old_len..]).map_err(|e| e.to_string())?;
        }
        self.save()
    }

    pub fn add_folder<P: AsRef<Path>>(&mut self, folder: P, universal: bool) -> Result<usize, String> {
        let mut raw_files = Vec::new();
        crate::collect_folder_files(folder.as_ref(), folder.as_ref(), &mut raw_files);
        let filtered: Vec<(String, Vec<u8>)> = raw_files
            .into_iter()
            .filter(|(name, data)| {
                self.files
                    .get(name)
                    .map(|existing| existing.original_size != data.len())
                    .unwrap_or(true)
            })
            .collect();
        self.add_raw_entries(filtered, universal)
    }

    pub fn add_file_list(
        &mut self,
        base_dir: &Path,
        rel_names: &[String],
        universal: bool,
    ) -> Result<usize, String> {
        let mut raw_files = Vec::new();
        for rel in rel_names {
            let trimmed = rel.trim();
            if trimmed.is_empty() || crate::is_archive_meta_file(trimmed) {
                continue;
            }
            let full_path = base_dir.join(trimmed.replace('/', std::path::MAIN_SEPARATOR_STR));
            if let Ok(meta) = fs::metadata(&full_path) {
                if !meta.is_file() {
                    continue;
                }
                if let Some(existing) = self.files.get(trimmed) {
                    if existing.original_size == meta.len() as usize {
                        continue;
                    }
                }
                if let Ok(bytes) = fs::read(&full_path) {
                    raw_files.push((trimmed.to_string(), bytes));
                }
            }
        }
        self.add_raw_entries(raw_files, universal)
    }

    fn add_raw_entries(&mut self, raw_files: Vec<(String, Vec<u8>)>, universal: bool) -> Result<usize, String> {
        if raw_files.is_empty() {
            return Ok(0);
        }
        let clustered = cluster_files_by_similarity(raw_files);
        for (name, _) in &clustered {
            if self.files.contains_key(name) {
                let _ = self.delete(name);
            }
        }
        let pool_bytes = fs::read(&self.pool_path).map_err(|e| e.to_string())?;
        let old_len = pool_bytes.len();
        let (mut pool, mut span_to_seg) = self.build_matcher(&pool_bytes);
        let mut pending = if universal { Some(Vec::new()) } else { None };
        let count = clustered.len();
        for (name, data) in clustered {
            self.add_into(&name, &data, &mut pool, &mut span_to_seg, universal, &mut pending, old_len);
        }
        if let Some(pend) = pending {
            if !pend.is_empty() {
                let mut f = OpenOptions::new()
                    .append(true)
                    .open(&self.pool_path)
                    .map_err(|e| e.to_string())?;
                f.write_all(&pend).map_err(|e| e.to_string())?;
            }
        } else if pool.arena.len() > old_len {
            let mut f = OpenOptions::new()
                .append(true)
                .open(&self.pool_path)
                .map_err(|e| e.to_string())?;
            f.write_all(&pool.arena[old_len..]).map_err(|e| e.to_string())?;
        }
        self.save()?;
        Ok(count)
    }

    pub fn read(&self, name: &str) -> Result<Vec<u8>, String> {
        let entry = self
            .files
            .get(name)
            .ok_or_else(|| format!("file not found: {name}"))?;
        let mut f = File::open(&self.pool_path).map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(entry.original_size);
        for &sid in &entry.segment_ids {
            let seg = self
                .segments
                .get(&sid)
                .ok_or_else(|| format!("missing segment {sid}"))?;
            f.seek(SeekFrom::Start(seg.offset as u64)).map_err(|e| e.to_string())?;
            let mut chunk = vec![0u8; seg.length];
            f.read_exact(&mut chunk).map_err(|e| e.to_string())?;
            if seg.codec == CODEC_LZMA {
                let dec = lzma_decompress_bytes(&chunk).ok_or_else(|| "lzma decompress failed".to_string())?;
                out.extend_from_slice(&dec);
            } else if seg.codec == CODEC_ZLIB {
                let dec = zlib_decompress(&chunk).ok_or_else(|| "zlib decompress failed".to_string())?;
                out.extend_from_slice(&dec);
            } else {
                out.extend_from_slice(&chunk);
            }
        }
        let restored = rewrap_by_mode(entry.wrap_mode, &out, &entry.wrap_meta).map_err(|e| e.to_string())?;
        if restored.len() != entry.original_size || fnv1a_64(&restored) != entry.digest {
            return Err("integrity check failed".to_string());
        }
        Ok(restored)
    }

    pub fn modify(&mut self, name: &str, new_data: &[u8]) -> Result<(), String> {
        if !self.files.contains_key(name) {
            return Err(format!("file not found: {name}"));
        }
        self.add_bytes(name, new_data)
    }

    pub fn delete(&mut self, name: &str) -> Result<(), String> {
        let entry = self
            .files
            .remove(name)
            .ok_or_else(|| format!("file not found: {name}"))?;
        for sid in entry.segment_ids {
            if let Some(seg) = self.segments.get_mut(&sid) {
                seg.refcount = seg.refcount.saturating_sub(1);
            }
        }
        self.save()
    }

    pub fn gc(&mut self) -> Result<usize, String> {
        let old_pool = fs::read(&self.pool_path).map_err(|e| e.to_string())?;
        let old_size = old_pool.len();
        let mut new_pool = Vec::new();
        let mut new_segs = BTreeMap::new();
        for (&sid, seg) in &self.segments {
            if seg.refcount > 0 {
                let new_off = new_pool.len();
                new_pool.extend_from_slice(&old_pool[seg.offset..seg.offset + seg.length]);
                new_segs.insert(
                    sid,
                    SegmentEntry {
                        seg_id: sid,
                        offset: new_off,
                        length: seg.length,
                        refcount: seg.refcount,
                        codec: seg.codec,
                    },
                );
            }
        }
        let freed = old_size.saturating_sub(new_pool.len());
        self.segments = new_segs;
        fs::write(&self.pool_path, &new_pool).map_err(|e| e.to_string())?;
        self.save()?;
        Ok(freed)
    }

    pub fn stats(&self) -> DriveStats {
        let pool_bytes = fs::metadata(&self.pool_path).map(|m| m.len() as usize).unwrap_or(0);
        let index_bytes = fs::metadata(&self.index_path).map(|m| m.len() as usize).unwrap_or(0);
        let raw_total_bytes: usize = self.files.values().map(|f| f.original_size).sum();
        let live_bytes: usize = self.segments.values().filter(|s| s.refcount > 0).map(|s| s.length).sum();
        let reclaimable_bytes: usize = self.segments.values().filter(|s| s.refcount == 0).map(|s| s.length).sum();
        let savings_pct = if raw_total_bytes == 0 {
            0.0
        } else {
            (1.0 - ((pool_bytes + index_bytes) as f64 / raw_total_bytes as f64)) * 100.0
        };
        DriveStats {
            file_count: self.files.len(),
            raw_total_bytes,
            pool_bytes,
            live_bytes,
            reclaimable_bytes,
            index_bytes,
            savings_pct,
        }
    }
}

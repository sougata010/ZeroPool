//! PE/ELF executable code-section dissector & reversible x86/x64 BCJ filter.

pub const WRAP_RAW: u8 = 0;
pub const WRAP_BINARY_BCJ: u8 = 4;

fn read_u16_le(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([b[off], b[off + 1]])
}

fn read_u32_le(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

fn read_u64_le(b: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        b[off],
        b[off + 1],
        b[off + 2],
        b[off + 3],
        b[off + 4],
        b[off + 5],
        b[off + 6],
        b[off + 7],
    ])
}

/// Bijective x86/x64 Branch/Call/Jump (E8/E9 rel32 <-> abs32) filter.
pub fn bcj_x86_transform(buf: &[u8], encode: bool) -> Vec<u8> {
    if buf.len() < 5 {
        return buf.to_vec();
    }
    let mut out = buf.to_vec();
    let mut pos = 0usize;
    let limit = out.len() - 4;
    while pos < limit {
        let op = out[pos];
        if op == 0xE8 || op == 0xE9 {
            let val = read_u32_le(&out, pos + 1);
            let msb = (val >> 24) & 0xFF;
            if msb == 0x00 || msb == 0xFF {
                let converted = if encode {
                    val.wrapping_add((pos + 5) as u32)
                } else {
                    val.wrapping_sub((pos + 5) as u32)
                };
                let new_msb = (converted >> 24) & 0xFF;
                if new_msb == 0x00 || new_msb == 0xFF {
                    out[pos + 1..pos + 5].copy_from_slice(&converted.to_le_bytes());
                    pos += 5;
                    continue;
                }
            }
        }
        pos += 1;
    }
    out
}

fn find_pe_code_ranges(data: &[u8]) -> Vec<(usize, usize)> {
    if data.len() < 64 || &data[0..2] != b"MZ" {
        return Vec::new();
    }
    let e_lfanew = read_u32_le(data, 0x3C) as usize;
    if e_lfanew + 24 > data.len() || &data[e_lfanew..e_lfanew + 4] != b"PE\x00\x00" {
        return Vec::new();
    }
    let num_sections = read_u16_le(data, e_lfanew + 6) as usize;
    let opt_hdr_size = read_u16_le(data, e_lfanew + 20) as usize;
    let sec_table_off = e_lfanew + 24 + opt_hdr_size;
    if sec_table_off + num_sections * 40 > data.len() {
        return Vec::new();
    }

    let mut ranges = Vec::new();
    for i in 0..num_sections {
        let off = sec_table_off + i * 40;
        let raw_size = read_u32_le(data, off + 16) as usize;
        let raw_ptr = read_u32_le(data, off + 20) as usize;
        let chars = read_u32_le(data, off + 36);
        if (chars & 0x2000_0020) != 0 && raw_size >= 64 && raw_ptr + raw_size <= data.len() {
            ranges.push((raw_ptr, raw_size));
        }
    }
    ranges.sort_unstable();
    ranges
}

fn find_elf_code_ranges(data: &[u8]) -> Vec<(usize, usize)> {
    if data.len() < 64 || &data[0..4] != b"\x7fELF" || data[5] != 1 {
        return Vec::new();
    }
    let mut ranges = Vec::new();
    if data[4] == 2 {
        let e_shoff = read_u64_le(data, 40) as usize;
        let e_shentsize = read_u16_le(data, 58) as usize;
        let e_shnum = read_u16_le(data, 60) as usize;
        if e_shoff > 0 && e_shentsize >= 64 && e_shoff + e_shentsize * e_shnum <= data.len() {
            for i in 0..e_shnum {
                let off = e_shoff + i * e_shentsize;
                let flags = read_u64_le(data, off + 8);
                let sh_off = read_u64_le(data, off + 24) as usize;
                let sh_size = read_u64_le(data, off + 32) as usize;
                if (flags & 0x4) != 0 && sh_size >= 64 && sh_off + sh_size <= data.len() {
                    ranges.push((sh_off, sh_size));
                }
            }
        }
    } else if data[4] == 1 {
        let e_shoff = read_u32_le(data, 32) as usize;
        let e_shentsize = read_u16_le(data, 46) as usize;
        let e_shnum = read_u16_le(data, 48) as usize;
        if e_shoff > 0 && e_shentsize >= 40 && e_shoff + e_shentsize * e_shnum <= data.len() {
            for i in 0..e_shnum {
                let off = e_shoff + i * e_shentsize;
                let flags = read_u32_le(data, off + 8);
                let sh_off = read_u32_le(data, off + 16) as usize;
                let sh_size = read_u32_le(data, off + 20) as usize;
                if (flags & 0x4) != 0 && sh_size >= 64 && sh_off + sh_size <= data.len() {
                    ranges.push((sh_off, sh_size));
                }
            }
        }
    }
    ranges.sort_unstable();
    ranges
}

pub fn unwrap_binary_bcj(data: &[u8]) -> (u8, Vec<u8>, Vec<u8>) {
    let ranges = if data.starts_with(b"MZ") {
        find_pe_code_ranges(data)
    } else if data.starts_with(b"\x7fELF") {
        find_elf_code_ranges(data)
    } else {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    };

    if ranges.is_empty() {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    }

    let mut out = data.to_vec();
    let mut valid = Vec::new();
    for (start, len) in ranges {
        let orig = &out[start..start + len];
        let enc = bcj_x86_transform(orig, true);
        if bcj_x86_transform(&enc, false) == orig {
            out[start..start + len].copy_from_slice(&enc);
            valid.push((start as u64, len as u64));
        }
    }

    if valid.is_empty() {
        return (WRAP_RAW, data.to_vec(), Vec::new());
    }

    let mut meta = Vec::with_capacity(4 + valid.len() * 16);
    meta.extend_from_slice(&(valid.len() as u32).to_le_bytes());
    for (start, len) in valid {
        meta.extend_from_slice(&start.to_le_bytes());
        meta.extend_from_slice(&len.to_le_bytes());
    }
    (WRAP_BINARY_BCJ, out, meta)
}

pub fn rewrap_binary_bcj(exposed: &[u8], meta: &[u8]) -> Result<Vec<u8>, &'static str> {
    if meta.len() < 4 {
        return Err("truncated BCJ metadata");
    }
    let count = read_u32_le(meta, 0) as usize;
    if meta.len() < 4 + count * 16 {
        return Err("corrupt BCJ metadata");
    }
    let mut out = exposed.to_vec();
    for i in 0..count {
        let pos = 4 + i * 16;
        let start = read_u64_le(meta, pos) as usize;
        let len = read_u64_le(meta, pos + 8) as usize;
        if start + len > out.len() {
            return Err("BCJ range out of bounds");
        }
        let dec = bcj_x86_transform(&out[start..start + len], false);
        out[start..start + len].copy_from_slice(&dec);
    }
    Ok(out)
}

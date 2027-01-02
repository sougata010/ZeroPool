"""Format-aware bit-exact unwrappers for File-Bin.

Exposes internal uncompressed bytes inside container formats (ZIP/DOCX/XLSX/PPTX,
PDF FlateDecode streams, PNG IDAT streams) so the Union Pool can deduplicate
shared fonts, XML, styles, and image scanlines across files.

Every unwrapper verifies at pack time that re-wrapping reproduces the exact
original bytes (0-byte diff); otherwise it safely keeps the raw original bytes.
"""

from __future__ import annotations

import io
import re
import struct
import zlib
import zipfile
from dataclasses import dataclass
from typing import List, Optional, Tuple

# Wrap modes stored in FileRecipe
WRAP_RAW = 0
WRAP_PDF_FLATE = 1
WRAP_ZIP_CONTAINER = 2
WRAP_PNG_IDAT = 3
WRAP_BINARY_BCJ = 4

_PDF_STREAM_RE = re.compile(rb"stream\r?\n(.*?)\r?\nendstream", re.DOTALL)


def _find_matching_zlib_level(raw_uncompressed: bytes, original_compressed: bytes) -> Optional[int]:
    """Return zlib compression level (6 or 9) that reproduces original_compressed bit-for-bit, or None."""
    # Use CMF/FLG FLEVEL bits (bits 6-7 of byte 1) to pick the likely level in 1 try.
    flevel = (original_compressed[1] >> 6) & 0x03 if len(original_compressed) >= 2 else 2
    candidates = (9,) if flevel == 3 else ((6,) if flevel == 2 else (6, 9))
    for level in candidates:
        if zlib.compress(raw_uncompressed, level=level) == original_compressed:
            return level
    return None


def _find_matching_raw_deflate_level(raw_uncompressed: bytes, original_deflate: bytes) -> Optional[int]:
    """Return raw deflate level (6 or 9) that reproduces original_deflate bit-for-bit, or None."""
    for level in (6, 9):
        comp = zlib.compressobj(level=level, wbits=-zlib.MAX_WBITS)
        if comp.compress(raw_uncompressed) + comp.flush() == original_deflate:
            return level
    return None


# ---------------------------------------------------------------------------
# PDF FlateDecode Unwrapper
# ---------------------------------------------------------------------------

def unwrap_pdf(data: bytes) -> Tuple[int, bytes, bytes]:
    """Unwrap zlib-compressed PDF streams when bit-exact re-compression is verified.

    Returns (wrap_mode, exposed_bytes, wrap_meta).
    Layout of exposed_bytes: concatenated raw segments (non-stream PDF text +
    decompressed stream payloads).
    """
    if not data.startswith(b"%PDF-"):
        return WRAP_RAW, data, b""

    segments: List[bytes] = []
    # meta records: (is_compressed: bool, zlib_level: int, length: int)
    meta_records: List[Tuple[int, int, int]] = []
    cursor = 0
    unwrapped_count = 0

    for m in _PDF_STREAM_RE.finditer(data):
        stream_start, stream_end = m.start(1), m.end(1)
        compressed_body = m.group(1)

        # Quick heuristic: zlib header starts with 0x78 (CMF)
        if len(compressed_body) >= 16 and compressed_body[0] == 0x78:
            try:
                raw_stream = zlib.decompress(compressed_body)
            except zlib.error:
                continue
            level = _find_matching_zlib_level(raw_stream, compressed_body)
            if level is not None:
                if stream_start > cursor:
                    prefix = data[cursor:stream_start]
                    segments.append(prefix)
                    meta_records.append((0, 0, len(prefix)))
                segments.append(raw_stream)
                meta_records.append((1, level, len(raw_stream)))
                cursor = stream_end
                unwrapped_count += 1

    if unwrapped_count == 0:
        return WRAP_RAW, data, b""

    if cursor < len(data):
        tail = data[cursor:]
        segments.append(tail)
        meta_records.append((0, 0, len(tail)))

    meta_out = bytearray(struct.pack("<I", len(meta_records)))
    for is_comp, level, length in meta_records:
        meta_out.extend(struct.pack("<BBQ", is_comp, level, length))

    return WRAP_PDF_FLATE, b"".join(segments), bytes(meta_out)


def rewrap_pdf(exposed_bytes: bytes, wrap_meta: bytes) -> bytes:
    """Reconstruct exact original PDF bytes from unwrapped segments + metadata."""
    count = struct.unpack("<I", wrap_meta[:4])[0]
    pos = 4
    exp_pos = 0
    out = bytearray()
    for _ in range(count):
        is_comp, level, length = struct.unpack("<BBQ", wrap_meta[pos : pos + 10])
        pos += 10
        chunk = exposed_bytes[exp_pos : exp_pos + length]
        exp_pos += length
        if is_comp:
            out.extend(zlib.compress(chunk, level=level))
        else:
            out.extend(chunk)
    return bytes(out)


# ---------------------------------------------------------------------------
# ZIP / DOCX / XLSX / PPTX Unwrapper
# ---------------------------------------------------------------------------

def unwrap_zip_container(data: bytes) -> Tuple[int, bytes, bytes]:
    """Unwrap DEFLATE entries in ZIP/DOCX/XLSX/PPTX if bit-exact re-pack is verified."""
    if not data.startswith(b"PK\x03\x04"):
        return WRAP_RAW, data, b""

    try:
        zf = zipfile.ZipFile(io.BytesIO(data), "r")
        infos = zf.infolist()
    except zipfile.BadZipFile:
        return WRAP_RAW, data, b""

    if not infos:
        return WRAP_RAW, data, b""

    # Parse local file headers to preserve exact ZIP framing & verify bit-exact rebuild.
    mv = memoryview(data)
    segments: List[bytes] = []
    meta_records: List[Tuple[int, int, int]] = []  # (is_deflate, level, exposed_len)
    cursor = 0
    unwrapped_count = 0

    for info in infos:
        lh_off = info.header_offset
        if lh_off < cursor or lh_off + 30 > len(mv) or bytes(mv[lh_off : lh_off + 4]) != b"PK\x03\x04":
            return WRAP_RAW, data, b""
        _, _, flags, comp_method, _, _, _, comp_size, _, fname_len, extra_len = struct.unpack(
            "<IHHHHHIIIHH", mv[lh_off : lh_off + 30]
        )
        data_start = lh_off + 30 + fname_len + extra_len
        data_end = data_start + comp_size
        if data_end > len(mv):
            return WRAP_RAW, data, b""

        # Only unwrap standard DEFLATE (method 8) without data-descriptor ambiguity
        if comp_method == 8 and (flags & 0x08) == 0 and comp_size >= 16:
            comp_bytes = bytes(mv[data_start:data_end])
            try:
                raw_entry = zlib.decompress(comp_bytes, wbits=-zlib.MAX_WBITS)
            except zlib.error:
                continue
            level = _find_matching_raw_deflate_level(raw_entry, comp_bytes)
            if level is not None:
                if data_start > cursor:
                    prefix = bytes(mv[cursor:data_start])
                    segments.append(prefix)
                    meta_records.append((0, 0, len(prefix)))
                segments.append(raw_entry)
                meta_records.append((1, level, len(raw_entry)))
                cursor = data_end
                unwrapped_count += 1

    if unwrapped_count == 0:
        return WRAP_RAW, data, b""

    if cursor < len(mv):
        tail = bytes(mv[cursor:])
        segments.append(tail)
        meta_records.append((0, 0, len(tail)))

    meta_out = bytearray(struct.pack("<I", len(meta_records)))
    for is_def, level, length in meta_records:
        meta_out.extend(struct.pack("<BBQ", is_def, level, length))

    return WRAP_ZIP_CONTAINER, b"".join(segments), bytes(meta_out)


def rewrap_zip_container(exposed_bytes: bytes, wrap_meta: bytes) -> bytes:
    """Reconstruct exact original ZIP/DOCX/XLSX bytes."""
    count = struct.unpack("<I", wrap_meta[:4])[0]
    pos = 4
    exp_pos = 0
    out = bytearray()
    for _ in range(count):
        is_def, level, length = struct.unpack("<BBQ", wrap_meta[pos : pos + 10])
        pos += 10
        chunk = exposed_bytes[exp_pos : exp_pos + length]
        exp_pos += length
        if is_def:
            comp = zlib.compressobj(level=level, wbits=-zlib.MAX_WBITS)
            out.extend(comp.compress(chunk) + comp.flush())
        else:
            out.extend(chunk)
    return bytes(out)


# ---------------------------------------------------------------------------
# PNG IDAT Unwrapper
# ---------------------------------------------------------------------------

def unwrap_png(data: bytes) -> Tuple[int, bytes, bytes]:
    """Unwrap concatenated PNG IDAT zlib stream if bit-exact re-compression is verified."""
    png_sig = b"\x89PNG\r\n\x1a\n"
    if not data.startswith(png_sig):
        return WRAP_RAW, data, b""

    pos = 8
    idat_slices: List[Tuple[int, int]] = []
    idat_payload = bytearray()
    while pos + 12 <= len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        ctype = data[pos + 4 : pos + 8]
        data_start = pos + 8
        data_end = data_start + length
        if data_end + 4 > len(data):
            return WRAP_RAW, data, b""
        if ctype == b"IDAT":
            idat_slices.append((data_start, data_end))
            idat_payload.extend(data[data_start:data_end])
        pos = data_end + 4

    if not idat_slices:
        return WRAP_RAW, data, b""

    comp_bytes = bytes(idat_payload)
    try:
        raw_scanlines = zlib.decompress(comp_bytes)
    except zlib.error:
        return WRAP_RAW, data, b""

    level = _find_matching_zlib_level(raw_scanlines, comp_bytes)
    if level is None:
        return WRAP_RAW, data, b""

    # Store non-IDAT-payload framing + raw_scanlines
    exposed = bytearray()
    frame_lens: List[int] = []
    cursor = 0
    for s_start, s_end in idat_slices:
        prefix = data[cursor:s_start]
        exposed.extend(prefix)
        frame_lens.append(len(prefix))
        frame_lens.append(s_end - s_start)  # original IDAT chunk payload length
        cursor = s_end
    tail = data[cursor:]
    exposed.extend(tail)
    frame_lens.append(len(tail))
    exposed.extend(raw_scanlines)

    meta_out = bytearray(struct.pack("<BQI", level, len(raw_scanlines), len(idat_slices)))
    for fl in frame_lens:
        meta_out.extend(struct.pack("<Q", fl))

    return WRAP_PNG_IDAT, bytes(exposed), bytes(meta_out)


def rewrap_png(exposed_bytes: bytes, wrap_meta: bytes) -> bytes:
    """Reconstruct exact original PNG bytes."""
    level, raw_len, idat_count = struct.unpack("<BQI", wrap_meta[:13])
    pos = 13
    frame_lens: List[int] = []
    for _ in range(2 * idat_count + 1):
        frame_lens.append(struct.unpack("<Q", wrap_meta[pos : pos + 8])[0])
        pos += 8

    raw_scanlines = exposed_bytes[-raw_len:] if raw_len > 0 else b""
    comp_bytes = zlib.compress(raw_scanlines, level=level)

    out = bytearray()
    exp_pos = 0
    comp_pos = 0
    for i in range(idat_count):
        prefix_len = frame_lens[2 * i]
        idat_len = frame_lens[2 * i + 1]
        out.extend(exposed_bytes[exp_pos : exp_pos + prefix_len])
        exp_pos += prefix_len
        out.extend(comp_bytes[comp_pos : comp_pos + idat_len])
        comp_pos += idat_len
    tail_len = frame_lens[-1]
    out.extend(exposed_bytes[exp_pos : exp_pos + tail_len])
    return bytes(out)


# ---------------------------------------------------------------------------
# PE / ELF Executable Instruction-Section Dissector & x86/x64 BCJ Filter
# ---------------------------------------------------------------------------

def _bcj_x86_transform(buf: bytes, encode: bool) -> bytes:
    """Bijective x86/x64 Branch/Call/Jump (E8/E9 rel32 <-> abs32) filter."""
    n = len(buf)
    if n < 5:
        return buf
    out = bytearray(buf)
    pos = 0
    limit = n - 4
    while pos < limit:
        op = out[pos]
        if op == 0xE8 or op == 0xE9:
            val = struct.unpack_from("<I", out, pos + 1)[0]
            if encode:
                # Filter only near relative offsets (high byte 0x00 or 0xFF)
                msb = (val >> 24) & 0xFF
                if msb == 0x00 or msb == 0xFF:
                    abs_val = (val + pos + 5) & 0xFFFFFFFF
                    # Ensure reversible high-byte tag
                    new_msb = (abs_val >> 24) & 0xFF
                    if new_msb == 0x00 or new_msb == 0xFF:
                        struct.pack_into("<I", out, pos + 1, abs_val)
                        pos += 5
                        continue
            else:
                msb = (val >> 24) & 0xFF
                if msb == 0x00 or msb == 0xFF:
                    rel_val = (val - pos - 5) & 0xFFFFFFFF
                    old_msb = (rel_val >> 24) & 0xFF
                    if old_msb == 0x00 or old_msb == 0xFF:
                        struct.pack_into("<I", out, pos + 1, rel_val)
                        pos += 5
                        continue
        pos += 1
    return bytes(out)


def _find_pe_code_ranges(data: bytes) -> List[Tuple[int, int]]:
    """Return [(file_offset, size)] of executable code sections in a PE (.exe/.dll)."""
    if len(data) < 64 or data[:2] != b"MZ":
        return []
    e_lfanew = struct.unpack_from("<I", data, 0x3C)[0]
    if e_lfanew + 24 > len(data) or data[e_lfanew : e_lfanew + 4] != b"PE\x00\x00":
        return []
    num_sections = struct.unpack_from("<H", data, e_lfanew + 6)[0]
    opt_hdr_size = struct.unpack_from("<H", data, e_lfanew + 20)[0]
    sec_table_off = e_lfanew + 24 + opt_hdr_size
    if sec_table_off + num_sections * 40 > len(data):
        return []

    ranges: List[Tuple[int, int]] = []
    for i in range(num_sections):
        off = sec_table_off + i * 40
        raw_size, raw_ptr, _, _, _, _, characteristics = struct.unpack_from("<IIIIHHI", data, off + 16)
        # IMAGE_SCN_CNT_CODE (0x20) or IMAGE_SCN_MEM_EXECUTE (0x20000000)
        if (characteristics & 0x20000020) and raw_size >= 64 and raw_ptr + raw_size <= len(data):
            ranges.append((raw_ptr, raw_size))
    ranges.sort()
    return ranges


def _find_elf_code_ranges(data: bytes) -> List[Tuple[int, int]]:
    """Return [(file_offset, size)] of executable sections in an ELF binary."""
    if len(data) < 64 or data[:4] != b"\x7fELF":
        return []
    ei_class = data[4]  # 1=32-bit, 2=64-bit
    ei_data = data[5]   # 1=little-endian
    if ei_data != 1:
        return []
    ranges: List[Tuple[int, int]] = []
    if ei_class == 2 and len(data) >= 64:
        e_shoff = struct.unpack_from("<Q", data, 40)[0]
        e_shentsize, e_shnum = struct.unpack_from("<HH", data, 58)
        if e_shoff and e_shentsize >= 64 and e_shoff + e_shentsize * e_shnum <= len(data):
            for i in range(e_shnum):
                off = e_shoff + i * e_shentsize
                sh_flags = struct.unpack_from("<Q", data, off + 8)[0]
                sh_offset, sh_size = struct.unpack_from("<QQ", data, off + 24)
                if (sh_flags & 0x4) and sh_size >= 64 and sh_offset + sh_size <= len(data):
                    ranges.append((sh_offset, sh_size))
    elif ei_class == 1 and len(data) >= 52:
        e_shoff = struct.unpack_from("<I", data, 32)[0]
        e_shentsize, e_shnum = struct.unpack_from("<HH", data, 46)
        if e_shoff and e_shentsize >= 40 and e_shoff + e_shentsize * e_shnum <= len(data):
            for i in range(e_shnum):
                off = e_shoff + i * e_shentsize
                sh_flags = struct.unpack_from("<I", data, off + 8)[0]
                sh_offset, sh_size = struct.unpack_from("<II", data, off + 16)
                if (sh_flags & 0x4) and sh_size >= 64 and sh_offset + sh_size <= len(data):
                    ranges.append((sh_offset, sh_size))
    ranges.sort()
    return ranges


def unwrap_binary_bcj(data: bytes) -> Tuple[int, bytes, bytes]:
    """Dissect PE/ELF executable code sections and apply reversible x86 BCJ filter."""
    ranges = _find_pe_code_ranges(data) if data.startswith(b"MZ") else _find_elf_code_ranges(data)
    if not ranges:
        return WRAP_RAW, data, b""

    out = bytearray(data)
    valid_ranges: List[Tuple[int, int]] = []
    for start, length in ranges:
        encoded = _bcj_x86_transform(bytes(out[start : start + length]), encode=True)
        # Verify exact bijectivity before accepting
        if _bcj_x86_transform(encoded, encode=False) == bytes(out[start : start + length]):
            out[start : start + length] = encoded
            valid_ranges.append((start, length))

    if not valid_ranges:
        return WRAP_RAW, data, b""

    meta = bytearray(struct.pack("<I", len(valid_ranges)))
    for start, length in valid_ranges:
        meta.extend(struct.pack("<QQ", start, length))
    return WRAP_BINARY_BCJ, bytes(out), bytes(meta)


def rewrap_binary_bcj(exposed_bytes: bytes, wrap_meta: bytes) -> bytes:
    """Reverse x86 BCJ filter on executable code sections to restore exact original binary."""
    count = struct.unpack_from("<I", wrap_meta, 0)[0]
    out = bytearray(exposed_bytes)
    pos = 4
    for _ in range(count):
        start, length = struct.unpack_from("<QQ", wrap_meta, pos)
        pos += 16
        out[start : start + length] = _bcj_x86_transform(bytes(out[start : start + length]), encode=False)
    return bytes(out)


def unwrap_by_content(name: str, data: bytes) -> Tuple[int, bytes, bytes]:
    """Automatically unwrap supported formats (PDF, ZIP/DOCX/XLSX, PNG, PE/ELF) if bit-exact."""
    lower = name.lower()
    if data.startswith(b"%PDF-") or lower.endswith(".pdf"):
        return unwrap_pdf(data)
    if data.startswith(b"PK\x03\x04") or lower.endswith((".docx", ".xlsx", ".pptx", ".odt", ".zip", ".apk", ".jar")):
        return unwrap_zip_container(data)
    if data.startswith(b"\x89PNG\r\n\x1a\n") or lower.endswith(".png"):
        return unwrap_png(data)
    if data.startswith((b"MZ", b"\x7fELF")) or lower.endswith((".exe", ".dll", ".so")):
        return unwrap_binary_bcj(data)
    return WRAP_RAW, data, b""


def rewrap_by_mode(wrap_mode: int, exposed_bytes: bytes, wrap_meta: bytes) -> bytes:
    """Restore original container bytes from unwrapped bytes + wrap_meta."""
    if wrap_mode == WRAP_RAW:
        return exposed_bytes
    if wrap_mode == WRAP_PDF_FLATE:
        return rewrap_pdf(exposed_bytes, wrap_meta)
    if wrap_mode == WRAP_ZIP_CONTAINER:
        return rewrap_zip_container(exposed_bytes, wrap_meta)
    if wrap_mode == WRAP_PNG_IDAT:
        return rewrap_png(exposed_bytes, wrap_meta)
    if wrap_mode == WRAP_BINARY_BCJ:
        return rewrap_binary_bcj(exposed_bytes, wrap_meta)
    raise ValueError(f"unsupported wrap_mode: {wrap_mode}")

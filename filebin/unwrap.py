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


def unwrap_by_content(name: str, data: bytes) -> Tuple[int, bytes, bytes]:
    """Automatically unwrap supported formats (PDF, ZIP/DOCX/XLSX, PNG) if bit-exact."""
    lower = name.lower()
    if data.startswith(b"%PDF-") or lower.endswith(".pdf"):
        return unwrap_pdf(data)
    if data.startswith(b"PK\x03\x04") or lower.endswith((".docx", ".xlsx", ".pptx", ".odt", ".zip", ".apk")):
        return unwrap_zip_container(data)
    if data.startswith(b"\x89PNG\r\n\x1a\n") or lower.endswith(".png"):
        return unwrap_png(data)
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
    raise ValueError(f"unsupported wrap_mode: {wrap_mode}")

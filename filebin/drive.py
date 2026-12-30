"""MMU-style On-Device Virtual Drive for File-Bin.

Models storage after an OS Memory Management Unit (MMU) with Paging/Segmentation
and Reference Counting:
  - Access (read) : Zero recalculation — direct segment/page-table seek + read.
  - Modify        : Updates only the modified file's page-table & segment refcounts.
  - Delete + GC   : Decrements segment refcounts and reclaims unreferenced bytes.
  - Add Folder    : Uses SimHash/fingerprint nearest-neighbor clustering to group
                    and merge the best-matching files first, backed by a compact
                    binary varint page table.
"""

from __future__ import annotations

import hashlib
import lzma
import mmap
import os
import struct
import zlib
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Set, Tuple

from .engine import (
    DEFAULT_MIN_MATCH,
    DEFAULT_WINDOW_SIZE,
    UnionPoolBuilder,
    _collect_input_files,
    decode_uvarint,
    encode_uvarint,
)
from .policy import _sample_bytes, shannon_entropy
from .unwrap import WRAP_RAW, rewrap_by_mode, unwrap_by_content

DRIVE_DATA_FILE = "pool.bin"
DRIVE_INDEX_FILE = "page_table.fidx"
FIDX_MAGIC = b"FIDX"
FIDX_VERSION = 2

CODEC_RAW = 0
CODEC_ZLIB = 1
CODEC_LZMA = 2


@dataclass
class SegmentEntry:
    """A physical segment in the Union Pool with reference counting and codec."""

    seg_id: int
    offset: int
    length: int
    refcount: int
    codec: int = CODEC_RAW


@dataclass
class DriveFileEntry:
    """Logical file's page/segment table."""

    name: str
    original_size: int
    digest_hex: str
    wrap_mode: int
    wrap_meta_hex: str
    segment_ids: List[int]


@dataclass(frozen=True)
class DriveStats:
    file_count: int
    raw_total_bytes: int
    pool_bytes: int
    live_bytes: int
    reclaimable_bytes: int
    index_bytes: int

    @property
    def savings_pct(self) -> float:
        if self.raw_total_bytes == 0:
            return 0.0
        total_used = self.pool_bytes + self.index_bytes
        return (1.0 - (total_used / self.raw_total_bytes)) * 100.0


def _decode_segment(data: bytes, codec: int) -> bytes:
    if codec == CODEC_RAW:
        return data
    if codec == CODEC_ZLIB:
        return zlib.decompress(data)
    if codec == CODEC_LZMA:
        return lzma.decompress(data)
    raise ValueError(f"unsupported segment codec: {codec}")


def _encode_segment(raw_data: bytes, universal: bool) -> Tuple[bytes, int]:
    """Compress segment with LZMA2 when universal=True and it strictly saves space."""
    if universal and len(raw_data) >= 128:
        comp = lzma.compress(raw_data, preset=6)
        if len(comp) < len(raw_data):
            return comp, CODEC_LZMA
    return raw_data, CODEC_RAW


def _shingle_sketch(data: bytes, k: int = 8, max_features: int = 32) -> Set[int]:
    """Extract a lightweight set of 32-bit shingle hashes for similarity search."""
    n = len(data)
    if n < k:
        return {zlib.crc32(data)} if data else set()
    stride = max(1, (n - k) // max_features)
    sketch: Set[int] = set()
    for pos in range(0, n - k + 1, stride):
        sketch.add(zlib.crc32(data[pos : pos + k]))
        if len(sketch) >= max_features:
            break
    return sketch


def cluster_files_by_similarity(files: Sequence[Tuple[str, bytes]]) -> List[Tuple[str, bytes]]:
    """Order files via greedy nearest-neighbor shingle similarity from best anchor."""
    if len(files) <= 2:
        return sorted(files, key=lambda item: (shannon_entropy(_sample_bytes(item[1])), -len(item[1])))

    sketches = [_shingle_sketch(data) for _, data in files]
    entropies = [shannon_entropy(_sample_bytes(data)) for _, data in files]

    # Pick lowest-entropy, largest file as initial anchor
    start_idx = min(range(len(files)), key=lambda i: (entropies[i], -len(files[i][1])))
    visited = [False] * len(files)
    ordered_indices: List[int] = [start_idx]
    visited[start_idx] = True
    pool_sketch: Set[int] = set(sketches[start_idx])

    for _ in range(len(files) - 1):
        best_idx = -1
        best_score = (-1, float("inf"))
        for i in range(len(files)):
            if visited[i]:
                continue
            overlap = len(sketches[i] & pool_sketch)
            score = (overlap, -entropies[i])
            if best_idx == -1 or score > best_score:
                best_idx = i
                best_score = score
        visited[best_idx] = True
        ordered_indices.append(best_idx)
        pool_sketch.update(sketches[best_idx])

    return [files[i] for i in ordered_indices]


class VirtualDrive:
    """On-device deduplicated drive supporting instant read, modify, delete, and GC."""

    def __init__(self, drive_dir: str | os.PathLike[str], *, tlb_capacity: int = 256) -> None:
        self.root = Path(drive_dir)
        self.pool_path = self.root / DRIVE_DATA_FILE
        self.index_path = self.root / DRIVE_INDEX_FILE
        self.segments: Dict[int, SegmentEntry] = {}
        self.files: Dict[str, DriveFileEntry] = {}
        self._next_seg_id = 1
        self._tlb_capacity = max(0, tlb_capacity)
        self._tlb: OrderedDict[int, bytes] = OrderedDict()

        if self.index_path.exists() and self.pool_path.exists():
            self._load()
        else:
            self.root.mkdir(parents=True, exist_ok=True)
            self.pool_path.write_bytes(b"")
            self._save()

    def _load(self) -> None:
        raw_file = self.index_path.read_bytes()
        if len(raw_file) < 5 or raw_file[:4] != FIDX_MAGIC:
            raise ValueError("invalid page_table.fidx header")
        if raw_file[4] != FIDX_VERSION:
            raise ValueError(f"unsupported page_table.fidx version: {raw_file[4]}")
        payload = zlib.decompress(raw_file[5:])
        mv = memoryview(payload)
        pos = 0

        self._next_seg_id, pos = decode_uvarint(mv, pos)
        seg_count, pos = decode_uvarint(mv, pos)
        self.segments = {}
        prev_sid = 0
        for _ in range(seg_count):
            delta_sid, pos = decode_uvarint(mv, pos)
            sid = prev_sid + delta_sid
            prev_sid = sid
            off, pos = decode_uvarint(mv, pos)
            length, pos = decode_uvarint(mv, pos)
            refc, pos = decode_uvarint(mv, pos)
            codec = mv[pos]
            pos += 1
            self.segments[sid] = SegmentEntry(seg_id=sid, offset=off, length=length, refcount=refc, codec=codec)

        file_count, pos = decode_uvarint(mv, pos)
        self.files = {}
        for _ in range(file_count):
            nlen, pos = decode_uvarint(mv, pos)
            name = bytes(mv[pos : pos + nlen]).decode("utf-8")
            pos += nlen
            orig_size, pos = decode_uvarint(mv, pos)
            digest_hex = bytes(mv[pos : pos + 16]).hex()
            pos += 16
            wrap_mode = mv[pos]
            pos += 1
            mlen, pos = decode_uvarint(mv, pos)
            wrap_meta_hex = bytes(mv[pos : pos + mlen]).hex()
            pos += mlen
            scount, pos = decode_uvarint(mv, pos)
            sids: List[int] = []
            for _ in range(scount):
                sid, pos = decode_uvarint(mv, pos)
                sids.append(sid)
            self.files[name] = DriveFileEntry(
                name=name,
                original_size=orig_size,
                digest_hex=digest_hex,
                wrap_mode=wrap_mode,
                wrap_meta_hex=wrap_meta_hex,
                segment_ids=sids,
            )

    def _save(self) -> None:
        # 2-Level Paging serialization:
        #   Level 1 (Page Directory): delta-encoded seg_ids for compact varint storage
        #   Level 2 (File Page Tables): run-length/delta-encoded segment_ids
        out = bytearray()
        out.extend(encode_uvarint(self._next_seg_id))
        sorted_segs = sorted(self.segments.values(), key=lambda s: s.seg_id)
        out.extend(encode_uvarint(len(sorted_segs)))
        prev_sid = 0
        for seg in sorted_segs:
            out.extend(encode_uvarint(seg.seg_id - prev_sid))
            prev_sid = seg.seg_id
            out.extend(encode_uvarint(seg.offset))
            out.extend(encode_uvarint(seg.length))
            out.extend(encode_uvarint(seg.refcount))
            out.append(seg.codec)

        out.extend(encode_uvarint(len(self.files)))
        for entry in self.files.values():
            nbytes = entry.name.encode("utf-8")
            out.extend(encode_uvarint(len(nbytes)))
            out.extend(nbytes)
            out.extend(encode_uvarint(entry.original_size))
            out.extend(bytes.fromhex(entry.digest_hex))
            out.append(entry.wrap_mode)
            mbytes = bytes.fromhex(entry.wrap_meta_hex)
            out.extend(encode_uvarint(len(mbytes)))
            if mbytes:
                out.extend(mbytes)
            out.extend(encode_uvarint(len(entry.segment_ids)))
            for sid in entry.segment_ids:
                out.extend(encode_uvarint(sid))

        header = FIDX_MAGIC + struct.pack("<B", FIDX_VERSION)
        self.index_path.write_bytes(header + zlib.compress(bytes(out), level=9))

    def _rebuild_matcher_from_live_pool(self, pool_bytes: bytes) -> Tuple[UnionPoolBuilder, Dict[Tuple[int, int], int], bytearray]:
        """Seed a UnionPoolBuilder with decoded live segments.

        Returns (builder, span_to_seg, raw_arena_prefix).
        """
        builder = UnionPoolBuilder(window_size=8, min_match=16)
        span_to_seg: Dict[Tuple[int, int], int] = {}
        # Fast path when all live segments are RAW: reuse pool_bytes directly
        all_raw = all(seg.codec == CODEC_RAW for seg in self.segments.values() if seg.refcount > 0)
        if all_raw:
            builder.arena = bytearray(pool_bytes)
            for seg in self.segments.values():
                if seg.refcount > 0:
                    span_to_seg[(seg.offset, seg.length)] = seg.seg_id
                    w = builder.window_size
                    end = seg.offset + seg.length - w + 1
                    stride = 1 if seg.length <= 65_536 else 4
                    for pos in range(seg.offset, max(seg.offset, end), stride):
                        key = bytes(builder.arena[pos : pos + w])
                        bucket = builder._index.get(key)
                        if bucket is None:
                            builder._index[key] = [pos]
                        elif len(bucket) < 12:
                            bucket.append(pos)
            return builder, span_to_seg, bytearray(pool_bytes)

        # Mixed RAW/LZMA live pool: decode each live segment into builder.arena
        for seg in self.segments.values():
            if seg.refcount > 0:
                raw_chunk = _decode_segment(pool_bytes[seg.offset : seg.offset + seg.length], seg.codec)
                raw_off = len(builder.arena)
                builder.arena.extend(raw_chunk)
                span_to_seg[(raw_off, len(raw_chunk))] = seg.seg_id
                w = builder.window_size
                end = raw_off + len(raw_chunk) - w + 1
                stride = 1 if len(raw_chunk) <= 65_536 else 4
                for pos in range(raw_off, max(raw_off, end), stride):
                    key = bytes(builder.arena[pos : pos + w])
                    bucket = builder._index.get(key)
                    if bucket is None:
                        builder._index[key] = [pos]
                    elif len(bucket) < 12:
                        bucket.append(pos)
        return builder, span_to_seg, bytearray()

    def _add_into_builder(
        self,
        name: str,
        data: bytes,
        builder: UnionPoolBuilder,
        span_to_seg: Dict[Tuple[int, int], int],
        *,
        universal: bool = False,
        pending_pool: Optional[bytearray] = None,
        base_pool_offset: int = 0,
    ) -> DriveFileEntry:
        """Deduplicate a single file against an active builder & register segments."""
        ent = shannon_entropy(_sample_bytes(data))
        if universal or ent < 7.6 or len(data) <= 2_097_152:
            wrap_mode, exposed, wrap_meta = unwrap_by_content(name, data)
        else:
            wrap_mode, exposed, wrap_meta = WRAP_RAW, data, b""

        prev_min = builder.min_match
        if ent >= 7.5 and len(data) > 65_536 and not universal:
            builder.min_match = 64

        recipe, _ = builder.add_file(name, exposed, smart_unwrap=False)
        builder.min_match = prev_min

        seg_ids: List[int] = []
        for span in recipe.spans:
            key = (span.offset, span.length)
            existing_id = span_to_seg.get(key)
            if existing_id is not None and existing_id in self.segments:
                self.segments[existing_id].refcount += 1
                seg_ids.append(existing_id)
            else:
                sid = self._next_seg_id
                self._next_seg_id += 1
                if universal and pending_pool is not None:
                    raw_slice = bytes(builder.arena[span.offset : span.offset + span.length])
                    enc_bytes, codec = _encode_segment(raw_slice, universal=True)
                    phys_off = base_pool_offset + len(pending_pool)
                    pending_pool.extend(enc_bytes)
                    phys_len = len(enc_bytes)
                else:
                    phys_off = span.offset
                    phys_len = span.length
                    codec = CODEC_RAW

                self.segments[sid] = SegmentEntry(
                    seg_id=sid,
                    offset=phys_off,
                    length=phys_len,
                    refcount=1,
                    codec=codec,
                )
                span_to_seg[key] = sid
                seg_ids.append(sid)

        digest_hex = hashlib.blake2b(data, digest_size=16).hexdigest()
        entry = DriveFileEntry(
            name=name,
            original_size=len(data),
            digest_hex=digest_hex,
            wrap_mode=wrap_mode,
            wrap_meta_hex=wrap_meta.hex(),
            segment_ids=seg_ids,
        )
        self.files[name] = entry
        return entry

    def add_bytes(self, name: str, data: bytes, *, universal: bool = False) -> DriveFileEntry:
        """Add or overwrite a single file in the drive."""
        if name in self.files:
            self.delete(name)
        pool_bytes = self.pool_path.read_bytes()
        builder, span_to_seg, _ = self._rebuild_matcher_from_live_pool(pool_bytes)
        old_len = len(builder.arena)
        pending = bytearray() if universal else None
        entry = self._add_into_builder(
            name,
            data,
            builder,
            span_to_seg,
            universal=universal,
            pending_pool=pending,
            base_pool_offset=len(pool_bytes),
        )
        if universal and pending:
            with self.pool_path.open("ab") as f:
                f.write(pending)
        elif not universal and len(builder.arena) > old_len:
            with self.pool_path.open("ab") as f:
                f.write(builder.arena[old_len:])
        self._save()
        return entry

    def add_folder(self, folder: str | os.PathLike[str], *, universal: bool = False) -> List[DriveFileEntry]:
        """Search & cluster a folder by similarity, then merge in a single fast pass."""
        resolved = _collect_input_files([folder])
        entries = [(name, path.read_bytes()) for name, path in resolved]
        clustered = cluster_files_by_similarity(entries)

        for name, _ in clustered:
            if name in self.files:
                self.delete(name)

        pool_bytes = self.pool_path.read_bytes()
        builder, span_to_seg, _ = self._rebuild_matcher_from_live_pool(pool_bytes)
        old_len = len(builder.arena)
        pending = bytearray() if universal else None

        added: List[DriveFileEntry] = []
        for name, data in clustered:
            added.append(
                self._add_into_builder(
                    name,
                    data,
                    builder,
                    span_to_seg,
                    universal=universal,
                    pending_pool=pending,
                    base_pool_offset=len(pool_bytes),
                )
            )

        if universal and pending:
            with self.pool_path.open("ab") as f:
                f.write(pending)
        elif not universal and len(builder.arena) > old_len:
            with self.pool_path.open("ab") as f:
                f.write(builder.arena[old_len:])
        self._save()
        return added

    def _tlb_get(self, sid: int) -> Optional[bytes]:
        if self._tlb_capacity == 0:
            return None
        val = self._tlb.get(sid)
        if val is not None:
            self._tlb.move_to_end(sid)
        return val

    def _tlb_put(self, sid: int, data: bytes) -> None:
        if self._tlb_capacity == 0 or len(data) > 262_144:
            return
        self._tlb[sid] = data
        self._tlb.move_to_end(sid)
        while len(self._tlb) > self._tlb_capacity:
            self._tlb.popitem(last=False)

    def read(self, name: str, *, verify: bool = True) -> bytes:
        """Zero-calculation direct access via page table + LRU TLB + mmap."""
        entry = self.files.get(name)
        if entry is None:
            raise KeyError(f"file not found in drive: {name}")

        out = bytearray()
        missing_sids = [sid for sid in entry.segment_ids if self._tlb_get(sid) is None]

        if not missing_sids:
            for sid in entry.segment_ids:
                out.extend(self._tlb_get(sid) or b"")
        else:
            pool_size = self.pool_path.stat().st_size
            with self.pool_path.open("rb") as f:
                mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) if pool_size > 0 else None
                try:
                    for sid in entry.segment_ids:
                        cached = self._tlb_get(sid)
                        if cached is not None:
                            out.extend(cached)
                            continue
                        seg = self.segments[sid]
                        if mm is None or seg.offset + seg.length > pool_size:
                            raise ValueError(f"corrupt segment {sid} for {name}")
                        chunk = _decode_segment(mm[seg.offset : seg.offset + seg.length], seg.codec)
                        self._tlb_put(sid, chunk)
                        out.extend(chunk)
                finally:
                    if mm is not None:
                        mm.close()

        restored = rewrap_by_mode(entry.wrap_mode, bytes(out), bytes.fromhex(entry.wrap_meta_hex))
        if verify:
            if len(restored) != entry.original_size:
                raise ValueError(f"size mismatch reading {name}")
            if hashlib.blake2b(restored, digest_size=16).hexdigest() != entry.digest_hex:
                raise ValueError(f"integrity check failed for {name}")
        return restored

    def modify(self, name: str, new_data: bytes) -> DriveFileEntry:
        """Recalculate only this file's page table and segment refcounts."""
        if name not in self.files:
            raise KeyError(f"file not found in drive: {name}")
        return self.add_bytes(name, new_data)

    def delete(self, name: str) -> None:
        """Delete a file by decrementing its segment refcounts."""
        entry = self.files.pop(name, None)
        if entry is None:
            raise KeyError(f"file not found in drive: {name}")
        for sid in entry.segment_ids:
            seg = self.segments.get(sid)
            if seg is not None:
                seg.refcount = max(0, seg.refcount - 1)
        self._save()

    def gc(self) -> int:
        """Compact pool.bin by reclaiming all segments with refcount == 0."""
        old_pool = self.pool_path.read_bytes()
        old_size = len(old_pool)
        new_pool = bytearray()
        new_segments: Dict[int, SegmentEntry] = {}

        for sid, seg in self.segments.items():
            if seg.refcount > 0:
                new_off = len(new_pool)
                new_pool.extend(old_pool[seg.offset : seg.offset + seg.length])
                new_segments[sid] = SegmentEntry(
                    seg_id=sid,
                    offset=new_off,
                    length=seg.length,
                    refcount=seg.refcount,
                    codec=seg.codec,
                )

        self.segments = new_segments
        self._tlb.clear()
        self.pool_path.write_bytes(bytes(new_pool))
        self._save()
        return max(0, old_size - len(new_pool))

    def stats(self) -> DriveStats:
        pool_bytes = self.pool_path.stat().st_size if self.pool_path.exists() else 0
        index_bytes = self.index_path.stat().st_size if self.index_path.exists() else 0
        raw_total = sum(f.original_size for f in self.files.values())
        live_bytes = sum(s.length for s in self.segments.values() if s.refcount > 0)
        reclaimable = sum(s.length for s in self.segments.values() if s.refcount == 0)
        return DriveStats(
            file_count=len(self.files),
            raw_total_bytes=raw_total,
            pool_bytes=pool_bytes,
            live_bytes=live_bytes,
            reclaimable_bytes=reclaimable,
            index_bytes=index_bytes,
        )

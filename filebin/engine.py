"""Core Inclusion-Exclusion Union-Pool deduplication engine (v2).

Implements a single-file archive (.fbin) based on:
  - A raw Union Pool (arena = A1 ∪ A2 ∪ ... ∪ An) where shared byte sequences
    are stored once without entropy encoding.
  - Format-aware bit-exact unwrapping (PDF FlateDecode, DOCX/ZIP DEFLATE,
    PNG IDAT) to expose shared internal data into the Union Pool.
  - A compact varint-encoded (offset, length) mapping table so any file can be
    accessed directly via seek + read using only its mapping pointers.

Design inspired by concepts from Venti (Quinlan & Dorward), FastCDC (Xia et al.),
EROFS (Gao et al.), and VCDIFF / RFC 3284 (Korn & Vo).
"""

from __future__ import annotations

import hashlib
import lzma
import os
import struct
import time
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

from .policy import (
    ContextualBanditPolicy,
    PackingAction,
    extract_batch_features,
    order_files_for_union_pool,
)
from .unwrap import WRAP_RAW, rewrap_by_mode, unwrap_by_content

MAGIC = b"FBIN"
VERSION = 2
FLAG_MAP_ZLIB = 1 << 0
FLAG_POOL_LZMA = 1 << 1
HEADER_FORMAT = "<4sBBQ"  # magic, version, flags, arena_size
HEADER_SIZE = struct.calcsize(HEADER_FORMAT)  # 14 bytes

DEFAULT_WINDOW_SIZE = 8
DEFAULT_MIN_MATCH = 8
MAX_BUCKET_CANDIDATES = 12
HASH_DIGEST_SIZE = 16  # 128-bit BLAKE2b


@dataclass(frozen=True)
class SpanRef:
    """A slice [offset, offset + length) inside the shared Union Pool."""

    offset: int
    length: int


@dataclass(frozen=True)
class FileRecipe:
    """Reconstruction mapping for a single file."""

    name: str
    original_size: int
    digest: bytes
    wrap_mode: int
    wrap_meta: bytes
    spans: Tuple[SpanRef, ...]


@dataclass(frozen=True)
class ArchiveStats:
    """Inclusion-Exclusion storage breakdown of a .fbin archive."""

    file_count: int
    raw_total_bytes: int
    exposed_total_bytes: int
    union_pool_bytes: int
    dedup_saved_bytes: int
    mapping_bytes: int
    archive_bytes: int

    @property
    def space_savings_pct(self) -> float:
        if self.raw_total_bytes == 0:
            return 0.0
        return (1.0 - (self.archive_bytes / self.raw_total_bytes)) * 100.0


@dataclass(frozen=True)
class PackResult:
    """Result of packing files into a .fbin archive."""

    archive_bytes: bytes
    stats: ArchiveStats
    recipes: Tuple[FileRecipe, ...]


def _file_digest(data: bytes) -> bytes:
    return hashlib.blake2b(data, digest_size=HASH_DIGEST_SIZE).digest()


def encode_uvarint(value: int) -> bytes:
    """Encode a non-negative integer as unsigned LEB128 varint."""
    if value < 0:
        raise ValueError("varint value must be non-negative")
    out = bytearray()
    while value >= 0x80:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


def decode_uvarint(buf: memoryview, pos: int) -> Tuple[int, int]:
    """Decode unsigned LEB128 varint from buf[pos:], returning (value, next_pos)."""
    result = 0
    shift = 0
    while True:
        if pos >= len(buf):
            raise ValueError("truncated varint in archive")
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return result, pos
        shift += 7
        if shift > 63:
            raise ValueError("varint overflow in archive")


def _merge_adjacent_spans(spans: List[SpanRef]) -> Tuple[SpanRef, ...]:
    """Coalesce contiguous arena references into single spans."""
    if not spans:
        return ()
    merged: List[SpanRef] = [spans[0]]
    for span in spans[1:]:
        prev = merged[-1]
        if prev.offset + prev.length == span.offset:
            merged[-1] = SpanRef(prev.offset, prev.length + span.length)
        else:
            merged.append(span)
    return tuple(merged)


class UnionPoolBuilder:
    """Builds A1 ∪ A2 ∪ ... ∪ An with adaptive anchor indexing and bidirectional extension."""

    def __init__(self, window_size: int = DEFAULT_WINDOW_SIZE, min_match: int = DEFAULT_MIN_MATCH) -> None:
        if window_size < 4:
            raise ValueError("window_size must be >= 4")
        if min_match < window_size:
            raise ValueError("min_match must be >= window_size")
        self.window_size = window_size
        self.min_match = min_match
        self.arena = bytearray()
        self._index: Dict[bytes, List[int]] = {}

    def _index_stride(self, length: int) -> int:
        if length <= 65_536:
            return 1
        if length <= 1_048_576:
            return 4
        return 8

    def _append_and_index(self, chunk: bytes) -> int:
        """Append unique bytes to the Union Pool and index anchor windows."""
        start = len(self.arena)
        self.arena.extend(chunk)
        w = self.window_size
        stride = self._index_stride(len(chunk))
        idx_start = max(0, start - w + 1)
        idx_end = len(self.arena) - w + 1
        arena = self.arena
        index = self._index
        for pos in range(idx_start, idx_end, stride):
            key = bytes(arena[pos : pos + w])
            bucket = index.get(key)
            if bucket is None:
                index[key] = [pos]
            elif len(bucket) < MAX_BUCKET_CANDIDATES:
                bucket.append(pos)
            else:
                bucket.pop(0)
                bucket.append(pos)
        return start

    def _find_best_match(self, data: bytes, pos: int, lit_start: int) -> Tuple[int, int, int]:
        """Find longest match in arena for data[pos:], extending both backward and forward.

        Returns (arena_start, data_start, match_len) or (-1, 0, 0).
        """
        w = self.window_size
        n = len(data)
        if pos + w > n:
            return -1, 0, 0
        key = data[pos : pos + w]
        candidates = self._index.get(key)
        if not candidates:
            return -1, 0, 0

        best_arena_start = -1
        best_data_start = 0
        best_len = 0
        arena = self.arena
        arena_len = len(arena)

        for cand in reversed(candidates):
            # Extend forward
            max_fwd = min(n - pos, arena_len - cand)
            fwd = w
            while fwd < max_fwd and arena[cand + fwd] == data[pos + fwd]:
                fwd += 1

            # Extend backward up to lit_start
            max_bwd = min(pos - lit_start, cand)
            bwd = 0
            while bwd < max_bwd and arena[cand - bwd - 1] == data[pos - bwd - 1]:
                bwd += 1

            total_len = fwd + bwd
            if total_len > best_len:
                best_len = total_len
                best_arena_start = cand - bwd
                best_data_start = pos - bwd
                if pos + fwd == n:
                    break

        if best_len < self.min_match:
            return -1, 0, 0
        return best_arena_start, best_data_start, best_len

    def add_file(self, name: str, data: bytes, *, smart_unwrap: bool = True) -> Tuple[FileRecipe, int]:
        """Deduplicate a file against the Union Pool and return (recipe, exposed_size)."""
        digest = _file_digest(data)
        orig_size = len(data)
        if orig_size == 0:
            return (
                FileRecipe(
                    name=name,
                    original_size=0,
                    digest=digest,
                    wrap_mode=WRAP_RAW,
                    wrap_meta=b"",
                    spans=(),
                ),
                0,
            )

        if smart_unwrap:
            wrap_mode, exposed, wrap_meta = unwrap_by_content(name, data)
        else:
            wrap_mode, exposed, wrap_meta = WRAP_RAW, data, b""

        n = len(exposed)
        scan_step = 1 if n <= 65_536 else (2 if n <= 1_048_576 else 4)
        spans: List[SpanRef] = []
        lit_start = 0
        pos = 0

        while pos <= n - self.window_size:
            a_start, d_start, match_len = self._find_best_match(exposed, pos, lit_start)
            if a_start >= 0:
                if d_start > lit_start:
                    arena_off = self._append_and_index(exposed[lit_start:d_start])
                    spans.append(SpanRef(arena_off, d_start - lit_start))
                spans.append(SpanRef(a_start, match_len))
                pos = d_start + match_len
                lit_start = pos
            else:
                pos += scan_step

        if lit_start < n:
            arena_off = self._append_and_index(exposed[lit_start:n])
            spans.append(SpanRef(arena_off, n - lit_start))

        recipe = FileRecipe(
            name=name,
            original_size=orig_size,
            digest=digest,
            wrap_mode=wrap_mode,
            wrap_meta=wrap_meta,
            spans=_merge_adjacent_spans(spans),
        )
        return recipe, n


def _serialize_recipes(recipes: Sequence[FileRecipe]) -> bytes:
    """Serialize file recipes into a compact binary mapping table."""
    out = bytearray()
    out.extend(encode_uvarint(len(recipes)))
    for recipe in recipes:
        name_bytes = recipe.name.encode("utf-8")
        out.extend(encode_uvarint(len(name_bytes)))
        out.extend(name_bytes)
        out.extend(encode_uvarint(recipe.original_size))
        out.extend(recipe.digest)
        out.append(recipe.wrap_mode)
        out.extend(encode_uvarint(len(recipe.wrap_meta)))
        if recipe.wrap_meta:
            out.extend(recipe.wrap_meta)
        out.extend(encode_uvarint(len(recipe.spans)))
        for span in recipe.spans:
            out.extend(encode_uvarint(span.offset))
            out.extend(encode_uvarint(span.length))
    return bytes(out)


def _deserialize_recipes(buf: memoryview, pos: int) -> Tuple[List[FileRecipe], int]:
    """Deserialize file recipes from buf[pos:]."""
    file_count, pos = decode_uvarint(buf, pos)
    recipes: List[FileRecipe] = []
    for _ in range(file_count):
        name_len, pos = decode_uvarint(buf, pos)
        name = bytes(buf[pos : pos + name_len]).decode("utf-8")
        pos += name_len
        orig_size, pos = decode_uvarint(buf, pos)
        digest = bytes(buf[pos : pos + HASH_DIGEST_SIZE])
        pos += HASH_DIGEST_SIZE
        wrap_mode = buf[pos]
        pos += 1
        meta_len, pos = decode_uvarint(buf, pos)
        wrap_meta = bytes(buf[pos : pos + meta_len])
        pos += meta_len
        span_count, pos = decode_uvarint(buf, pos)
        spans: List[SpanRef] = []
        for _ in range(span_count):
            off, pos = decode_uvarint(buf, pos)
            length, pos = decode_uvarint(buf, pos)
            spans.append(SpanRef(off, length))
        recipes.append(
            FileRecipe(
                name=name,
                original_size=orig_size,
                digest=digest,
                wrap_mode=wrap_mode,
                wrap_meta=wrap_meta,
                spans=tuple(spans),
            )
        )
    return recipes, pos


def pack_bytes_map(
    files: Iterable[Tuple[str, bytes]],
    *,
    window_size: int = DEFAULT_WINDOW_SIZE,
    min_match: int = DEFAULT_MIN_MATCH,
    smart_unwrap: bool = True,
    compress_mapping: bool = True,
    compress_pool: bool = False,
) -> PackResult:
    """Pack an iterable of (name, bytes) pairs into a .fbin archive."""
    builder = UnionPoolBuilder(window_size=window_size, min_match=min_match)
    recipes: List[FileRecipe] = []
    raw_total = 0
    exposed_total = 0

    for name, data in files:
        raw_total += len(data)
        recipe, exp_size = builder.add_file(name, data, smart_unwrap=smart_unwrap)
        exposed_total += exp_size
        recipes.append(recipe)

    arena_bytes = bytes(builder.arena)
    union_len = len(arena_bytes)
    flags = 0
    if compress_pool and union_len > 0:
        comp_pool = lzma.compress(arena_bytes, preset=6)
        if len(comp_pool) < union_len:
            arena_bytes = comp_pool
            flags |= FLAG_POOL_LZMA

    mapping_bytes = _serialize_recipes(recipes)
    if compress_mapping and len(mapping_bytes) > 64:
        comp_map = zlib.compress(mapping_bytes, level=9)
        if len(comp_map) < len(mapping_bytes):
            mapping_bytes = comp_map
            flags |= FLAG_MAP_ZLIB

    header = struct.pack(HEADER_FORMAT, MAGIC, VERSION, flags, len(arena_bytes))
    archive_bytes = header + arena_bytes + mapping_bytes

    stats = ArchiveStats(
        file_count=len(recipes),
        raw_total_bytes=raw_total,
        exposed_total_bytes=exposed_total,
        union_pool_bytes=union_len,
        dedup_saved_bytes=max(0, exposed_total - union_len),
        mapping_bytes=HEADER_SIZE + len(mapping_bytes),
        archive_bytes=len(archive_bytes),
    )
    return PackResult(archive_bytes=archive_bytes, stats=stats, recipes=tuple(recipes))


def _parse_header(header_bytes: bytes) -> Tuple[int, int]:
    """Validate 14-byte .fbin header and return (flags, arena_size)."""
    if len(header_bytes) < HEADER_SIZE:
        raise ValueError("invalid .fbin archive header")
    magic, version, flags, arena_size = struct.unpack(HEADER_FORMAT, header_bytes[:HEADER_SIZE])
    if magic != MAGIC:
        raise ValueError("invalid .fbin archive magic")
    if version != VERSION:
        raise ValueError(f"unsupported .fbin version: {version}")
    if flags & ~(FLAG_MAP_ZLIB | FLAG_POOL_LZMA):
        raise ValueError(f"unsupported .fbin flags: {flags}")
    return flags, arena_size


def _decode_mapping(mapping_raw: bytes, flags: int) -> List[FileRecipe]:
    if flags & FLAG_MAP_ZLIB:
        mapping_raw = zlib.decompress(mapping_raw)
    recipes, end_pos = _deserialize_recipes(memoryview(mapping_raw), 0)
    if end_pos != len(mapping_raw):
        raise ValueError("trailing unexpected bytes in archive mapping")
    return recipes


def _parse_archive(archive_bytes: bytes) -> Tuple[bytes, List[FileRecipe], ArchiveStats]:
    """Parse an in-memory .fbin archive and return (arena, recipes, stats)."""
    flags, arena_size = _parse_header(archive_bytes)
    arena_end = HEADER_SIZE + arena_size
    if arena_end > len(archive_bytes):
        raise ValueError("truncated union pool in archive")

    mv = memoryview(archive_bytes)
    arena = bytes(mv[HEADER_SIZE:arena_end])
    if flags & FLAG_POOL_LZMA:
        arena = lzma.decompress(arena)
    recipes = _decode_mapping(bytes(mv[arena_end:]), flags)

    raw_total = sum(r.original_size for r in recipes)
    exposed_total = sum(sum(s.length for s in r.spans) for r in recipes)
    mapping_bytes = HEADER_SIZE + (len(mv) - arena_end)
    stats = ArchiveStats(
        file_count=len(recipes),
        raw_total_bytes=raw_total,
        exposed_total_bytes=exposed_total,
        union_pool_bytes=len(arena),
        dedup_saved_bytes=max(0, exposed_total - len(arena)),
        mapping_bytes=mapping_bytes,
        archive_bytes=len(archive_bytes),
    )
    return arena, recipes, stats


def inspect_archive(archive_path: str | os.PathLike[str]) -> Tuple[ArchiveStats, Tuple[FileRecipe, ...]]:
    """Inspect a .fbin archive by reading only the header and mapping table."""
    path = Path(archive_path)
    total_size = path.stat().st_size
    with path.open("rb") as f:
        header_bytes = f.read(HEADER_SIZE)
        flags, arena_size = _parse_header(header_bytes)
        mapping_offset = HEADER_SIZE + arena_size
        if mapping_offset > total_size:
            raise ValueError("truncated union pool in archive")
        f.seek(mapping_offset)
        mapping_raw = f.read()

    recipes = _decode_mapping(mapping_raw, flags)
    raw_total = sum(r.original_size for r in recipes)
    exposed_total = sum(sum(s.length for s in r.spans) for r in recipes)
    stats = ArchiveStats(
        file_count=len(recipes),
        raw_total_bytes=raw_total,
        exposed_total_bytes=exposed_total,
        union_pool_bytes=arena_size,
        dedup_saved_bytes=max(0, exposed_total - arena_size),
        mapping_bytes=HEADER_SIZE + len(mapping_raw),
        archive_bytes=total_size,
    )
    return stats, tuple(recipes)


def read_file_from_archive(
    archive_path: str | os.PathLike[str],
    filename: str,
    *,
    verify: bool = True,
) -> bytes:
    """Direct access to a single file using only its mapping spans.

    Seeks directly to the mapping table, then seeks to each (offset, length)
    slice in the raw Union Pool without reading any other file.
    """
    path = Path(archive_path)
    with path.open("rb") as f:
        header_bytes = f.read(HEADER_SIZE)
        flags, arena_size = _parse_header(header_bytes)
        f.seek(HEADER_SIZE + arena_size)
        mapping_raw = f.read()

        recipes = _decode_mapping(mapping_raw, flags)
        target = next((r for r in recipes if r.name == filename), None)
        if target is None:
            raise KeyError(f"file not found in archive: {filename}")

        out = bytearray()
        if flags & FLAG_POOL_LZMA:
            f.seek(HEADER_SIZE)
            arena_mv = memoryview(lzma.decompress(f.read(arena_size)))
            for span in target.spans:
                if span.offset + span.length > len(arena_mv):
                    raise ValueError(f"corrupt span reference for {target.name}")
                out.extend(arena_mv[span.offset : span.offset + span.length])
        else:
            for span in target.spans:
                if span.offset + span.length > arena_size:
                    raise ValueError(f"corrupt span reference for {target.name}")
                f.seek(HEADER_SIZE + span.offset)
                chunk = f.read(span.length)
                if len(chunk) != span.length:
                    raise ValueError(f"unexpected EOF reading span for {target.name}")
                out.extend(chunk)

    restored = rewrap_by_mode(target.wrap_mode, bytes(out), target.wrap_meta)
    if verify:
        if len(restored) != target.original_size:
            raise ValueError(f"size mismatch restoring {target.name}")
        if _file_digest(restored) != target.digest:
            raise ValueError(f"integrity verification failed for {target.name}")
    return restored


def unpack_to_bytes_map(archive_bytes: bytes, *, verify: bool = True) -> Dict[str, bytes]:
    """Reconstruct all original files from a .fbin archive in memory."""
    arena, recipes, _ = _parse_archive(archive_bytes)
    arena_mv = memoryview(arena)
    restored_map: Dict[str, bytes] = {}

    for recipe in recipes:
        out = bytearray()
        for span in recipe.spans:
            if span.offset + span.length > len(arena_mv):
                raise ValueError(f"corrupt span reference for {recipe.name}")
            out.extend(arena_mv[span.offset : span.offset + span.length])
        restored = rewrap_by_mode(recipe.wrap_mode, bytes(out), recipe.wrap_meta)
        if verify:
            if len(restored) != recipe.original_size:
                raise ValueError(f"size mismatch restoring {recipe.name}")
            if _file_digest(restored) != recipe.digest:
                raise ValueError(f"integrity verification failed for {recipe.name}")
        restored_map[recipe.name] = restored

    return restored_map


def _collect_input_files(inputs: Sequence[str | os.PathLike[str]]) -> List[Tuple[str, Path]]:
    """Resolve file and directory inputs into (archive_relative_name, path) pairs."""
    collected: List[Tuple[str, Path]] = []
    for item in inputs:
        p = Path(item)
        if not p.exists():
            raise FileNotFoundError(f"input path does not exist: {p}")
        if p.is_file():
            collected.append((p.name, p))
        elif p.is_dir():
            base = p.parent
            for child in sorted(p.rglob("*")):
                if child.is_file():
                    collected.append((child.relative_to(base).as_posix(), child))
    return collected


def pack_files(
    inputs: Sequence[str | os.PathLike[str]],
    output_archive: str | os.PathLike[str],
    *,
    window_size: int = DEFAULT_WINDOW_SIZE,
    min_match: int = DEFAULT_MIN_MATCH,
    smart_unwrap: bool = True,
    compress_mapping: bool = True,
) -> PackResult:
    """Pack files/directories on disk into a .fbin archive."""
    resolved = _collect_input_files(inputs)
    entries = ((name, path.read_bytes()) for name, path in resolved)
    result = pack_bytes_map(
        entries,
        window_size=window_size,
        min_match=min_match,
        smart_unwrap=smart_unwrap,
        compress_mapping=compress_mapping,
    )
    out_path = Path(output_archive)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(result.archive_bytes)
    return result


def pack_with_rl(
    inputs: Sequence[str | os.PathLike[str]],
    output_archive: str | os.PathLike[str],
    *,
    policy_path: Optional[Path] = None,
) -> Tuple[PackResult, PackingAction, float]:
    """Pack files using the RL Contextual Bandit to choose ordering & strategy.

    Returns (PackResult, chosen_action, reward).
    """
    resolved = _collect_input_files(inputs)
    entries = [(name, path.read_bytes()) for name, path in resolved]
    ordered = order_files_for_union_pool(entries)

    features = extract_batch_features(ordered)
    bandit = ContextualBanditPolicy(policy_path=policy_path)
    action = bandit.select_action(features)

    t0 = time.perf_counter()
    result = pack_bytes_map(
        ordered,
        window_size=action.window_size,
        min_match=action.min_match,
        smart_unwrap=action.smart_unwrap,
    )
    elapsed = time.perf_counter() - t0

    raw = max(1, result.stats.raw_total_bytes)
    savings_ratio = (result.stats.raw_total_bytes - result.stats.archive_bytes) / raw
    # Penalize excessive latency lightly so bandit learns speed vs savings tradeoff
    mb_processed = raw / 1_048_576.0
    time_penalty = 0.01 * (elapsed / max(0.1, mb_processed))
    reward = max(-1.0, min(1.0, savings_ratio - time_penalty))
    bandit.update(action.name, features, reward)

    out_path = Path(output_archive)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(result.archive_bytes)
    return result, action, reward


def optimize_pack(
    inputs: Sequence[str | os.PathLike[str]],
    output_archive: str | os.PathLike[str],
    *,
    allow_pool_lzma: bool = True,
) -> Tuple[PackResult, str, List[Tuple[str, int, float]]]:
    """Search multiple packing strategies on a folder and write the smallest archive.

    Returns (best_result, best_strategy_name, comparison_table[(name, bytes, secs)]).
    """
    resolved = _collect_input_files(inputs)
    entries = [(name, path.read_bytes()) for name, path in resolved]
    ordered = order_files_for_union_pool(entries)

    candidates: List[Tuple[str, int, int, bool, bool]] = [
        ("zero_decode_fine", 8, 8, True, False),
        ("zero_decode_balanced", 12, 16, True, False),
        ("zero_decode_coarse", 16, 64, False, False),
    ]
    if allow_pool_lzma:
        candidates.append(("solid_lzma_union", 8, 16, True, True))

    best_res: Optional[PackResult] = None
    best_name = ""
    table: List[Tuple[str, int, float]] = []

    for label, win, mm, unwrap, comp_pool in candidates:
        t0 = time.perf_counter()
        res = pack_bytes_map(
            ordered,
            window_size=win,
            min_match=mm,
            smart_unwrap=unwrap,
            compress_pool=comp_pool,
        )
        dt = time.perf_counter() - t0
        table.append((label, res.stats.archive_bytes, dt))
        if best_res is None or res.stats.archive_bytes < best_res.stats.archive_bytes:
            best_res = res
            best_name = label

    assert best_res is not None
    out_path = Path(output_archive)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(best_res.archive_bytes)
    return best_res, best_name, table


def unpack_archive(
    archive_path: str | os.PathLike[str],
    output_dir: str | os.PathLike[str],
    *,
    verify: bool = True,
) -> List[Path]:
    """Extract and verify all files from a .fbin archive into output_dir."""
    archive_bytes = Path(archive_path).read_bytes()
    restored = unpack_to_bytes_map(archive_bytes, verify=verify)
    dest_root = Path(output_dir).resolve()
    dest_root.mkdir(parents=True, exist_ok=True)

    written: List[Path] = []
    for rel_name, content in restored.items():
        target = (dest_root / rel_name).resolve()
        if dest_root != target and dest_root not in target.parents:
            raise ValueError(f"unsafe archive path: {rel_name}")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        written.append(target)
    return written

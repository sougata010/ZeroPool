"""File-Bin: Zero-Decode Inclusion-Exclusion Union-Pool Deduplication Engine."""

from .drive import DriveStats, VirtualDrive
from .engine import (
    ArchiveStats,
    FileRecipe,
    PackResult,
    SpanRef,
    inspect_archive,
    optimize_pack,
    pack_bytes_map,
    pack_files,
    pack_with_rl,
    read_file_from_archive,
    unpack_archive,
    unpack_to_bytes_map,
)

__all__ = [
    "ArchiveStats",
    "DriveStats",
    "FileRecipe",
    "PackResult",
    "SpanRef",
    "VirtualDrive",
    "inspect_archive",
    "optimize_pack",
    "pack_bytes_map",
    "pack_files",
    "pack_with_rl",
    "read_file_from_archive",
    "unpack_archive",
    "unpack_to_bytes_map",
]

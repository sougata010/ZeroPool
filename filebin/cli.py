"""Command-line interface for File-Bin."""

from __future__ import annotations

import argparse
import sys
import tempfile
from pathlib import Path
from typing import List, Optional

from .drive import VirtualDrive
from .engine import (
    ArchiveStats,
    inspect_archive,
    optimize_pack,
    pack_bytes_map,
    pack_files,
    pack_with_rl,
    read_file_from_archive,
    unpack_archive,
    unpack_to_bytes_map,
)
from .policy import ContextualBanditPolicy
from .server import run_server
from .unwrap import WRAP_BINARY_BCJ, WRAP_PDF_FLATE, WRAP_PNG_IDAT, WRAP_RAW, WRAP_ZIP_CONTAINER

_WRAP_LABELS = {
    WRAP_RAW: "raw",
    WRAP_PDF_FLATE: "pdf-unwrapped",
    WRAP_ZIP_CONTAINER: "zip/docx-unwrapped",
    WRAP_PNG_IDAT: "png-unwrapped",
    WRAP_BINARY_BCJ: "pe/elf-bcj",
}


def _print_stats(stats: ArchiveStats, label: str = "File-Bin Archive") -> None:
    print(f"=== {label} ===")
    print(f"  Files packed        : {stats.file_count}")
    print(f"  Sum of raw files    : {stats.raw_total_bytes} B")
    if stats.exposed_total_bytes != stats.raw_total_bytes:
        print(f"  Unwrapped exposed   : {stats.exposed_total_bytes} B")
    print(f"  Union Pool |U Ai|   : {stats.union_pool_bytes} B")
    print(f"  Overlap deduplicated: {stats.dedup_saved_bytes} B")
    print(f"  Mapping + header    : {stats.mapping_bytes} B")
    print(f"  Final archive size  : {stats.archive_bytes} B (raw zero-decode pool)")
    print(f"  Net space savings   : {stats.space_savings_pct:.2f}%")


def _run_demo() -> int:
    print("1) Exact User Example: Two 50B files sharing 30B (Zero-Decode)")
    shared_30b = b"SHARED_DATA_BLOCK_30_BYTES_!!!"
    assert len(shared_30b) == 30
    file_a = b"ALPHA_0001" + shared_30b + b"OMEGA_0001"
    file_b = b"BRAVO_0002" + shared_30b + b"ZULU__0002"
    assert len(file_a) == 50 and len(file_b) == 50

    res = pack_bytes_map([("a.bin", file_a), ("b.bin", file_b)])
    restored = unpack_to_bytes_map(res.archive_bytes, verify=True)
    assert restored["a.bin"] == file_a and restored["b.bin"] == file_b
    _print_stats(res.stats, "50B + 50B (30B shared -> 70B Union Pool)")
    print("  Mapping recipes (direct seek+read offsets into Union Pool):")
    for r in res.recipes:
        spans_str = ", ".join(f"[{s.offset}:{s.offset + s.length}]" for s in r.spans)
        print(f"    - {r.name}: {spans_str}")

    with tempfile.TemporaryDirectory() as tmpdir:
        demo_path = Path(tmpdir) / "demo.fbin"
        demo_path.write_bytes(res.archive_bytes)
        direct_b = read_file_from_archive(demo_path, "b.bin", verify=True)
        assert direct_b == file_b
    print("  Direct seek+read of 'b.bin' via mapping only: OK (BLAKE2b verified)")

    print("\n2) Multi-File Scaling (n = 2, 5, 10, 25 files, 200B each, ~78% shared)")
    template = b"HEADER_V1_" + (b"COMMON_PAYLOAD_DATA_" * 7) + b"FOOTER"  # 156B shared
    for n in (2, 5, 10, 25):
        batch = []
        for i in range(n):
            unique = f"USER_{i:03d}_RECORD_{i * 17:04d}_END".ljust(44, "_").encode("ascii")
            batch.append((f"rec_{i:02d}.bin", template[:100] + unique + template[100:]))
        r = pack_bytes_map(batch)
        restored_batch = unpack_to_bytes_map(r.archive_bytes, verify=True)
        assert len(restored_batch) == n
        print(
            f"  n={n:2d} | raw={r.stats.raw_total_bytes:5d} B | "
            f"union_pool={r.stats.union_pool_bytes:4d} B | "
            f"mapping={r.stats.mapping_bytes:4d} B | "
            f"total={r.stats.archive_bytes:4d} B ({r.stats.space_savings_pct:5.1f}% saved)"
        )
    print("\nAll restorations verified bit-for-bit via BLAKE2b.")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="filebin",
        description="File-Bin: Zero-Decode Inclusion-Exclusion Union-Pool Archive",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_pack = sub.add_parser("pack", help="Pack files/directories into one .fbin file")
    p_pack.add_argument("output", help="Output .fbin archive path")
    p_pack.add_argument("inputs", nargs="+", help="Input files or directories")
    p_pack.add_argument("--window", type=int, default=8, help="Rolling match window in bytes (default: 8)")
    p_pack.add_argument("--min-match", type=int, default=8, help="Minimum shared match length in bytes (default: 8)")
    p_pack.add_argument("--no-unwrap", action="store_true", help="Disable format-aware PDF/DOCX/PNG unwrapping")
    p_pack.add_argument("--rl", action="store_true", help="Use RL Contextual Bandit to choose ordering & strategy")
    p_pack.add_argument("--policy-file", help="Path to RL policy weights JSON (default: ~/.filebin/policy.json)")

    p_policy = sub.add_parser("policy", help="Inspect learned RL Contextual Bandit statistics")
    p_policy.add_argument("--policy-file", help="Path to RL policy weights JSON (default: ~/.filebin/policy.json)")

    p_opt = sub.add_parser("optimize", help="Search multiple strategies on a folder and pick the smallest archive")
    p_opt.add_argument("output", help="Output .fbin archive path")
    p_opt.add_argument("inputs", nargs="+", help="Input files or directories")
    p_opt.add_argument("--zero-decode-only", action="store_true", help="Restrict search to raw zero-decode modes")

    p_read = sub.add_parser("read", help="Directly read one file via mapping offsets (no decoding)")
    p_read.add_argument("archive", help="Input .fbin archive path")
    p_read.add_argument("filename", help="Exact file name inside the archive")
    p_read.add_argument("-o", "--out", help="Write output to file instead of stdout")
    p_read.add_argument("--no-verify", action="store_true", help="Skip BLAKE2b verification")

    p_unpack = sub.add_parser("unpack", help="Restore all files from a .fbin archive")
    p_unpack.add_argument("archive", help="Input .fbin archive path")
    p_unpack.add_argument("output_dir", help="Destination directory")
    p_unpack.add_argument("--no-verify", action="store_true", help="Skip BLAKE2b verification")

    p_inspect = sub.add_parser("inspect", help="Inspect a .fbin archive and its mapping recipes")
    p_inspect.add_argument("archive", help="Input .fbin archive path")

    sub.add_parser("demo", help="Run the 50B+50B and multi-file scaling demonstration")

    p_drive = sub.add_parser("drive", help="On-device MMU-style Virtual Drive (add/read/modify/delete/gc/stats)")
    drive_sub = p_drive.add_subparsers(dest="drive_cmd", required=True)

    d_add = drive_sub.add_parser("add", help="Add a file or folder to the Virtual Drive")
    d_add.add_argument("drive_dir", help="Virtual Drive directory")
    d_add.add_argument("target", help="File or folder to add")
    d_add.add_argument("--universal", action="store_true", help="Enable per-segment LZMA2 compression when smaller")

    d_read = drive_sub.add_parser("read", help="Zero-calculation direct read from the Virtual Drive")
    d_read.add_argument("drive_dir", help="Virtual Drive directory")
    d_read.add_argument("name", help="File name inside the Virtual Drive")
    d_read.add_argument("-o", "--out", help="Write output to file instead of stdout")

    d_mod = drive_sub.add_parser("modify", help="Modify a file (recalculates only its page table)")
    d_mod.add_argument("drive_dir", help="Virtual Drive directory")
    d_mod.add_argument("name", help="File name inside the Virtual Drive")
    d_mod.add_argument("source", help="Local file with new contents")

    d_del = drive_sub.add_parser("delete", help="Delete a file and decrement segment refcounts")
    d_del.add_argument("drive_dir", help="Virtual Drive directory")
    d_del.add_argument("name", help="File name inside the Virtual Drive")

    d_gc = drive_sub.add_parser("gc", help="Reclaim unreferenced segments (refcount == 0)")
    d_gc.add_argument("drive_dir", help="Virtual Drive directory")

    d_stats = drive_sub.add_parser("stats", help="Show Virtual Drive storage stats")
    d_stats.add_argument("drive_dir", help="Virtual Drive directory")

    p_serve = sub.add_parser("serve", help="Start local HTTP API bridge for the React Native Drive UI")
    p_serve.add_argument("drive_dir", help="Virtual Drive directory")
    p_serve.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    p_serve.add_argument("--port", type=int, default=8787, help="Bind port (default: 8787)")

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "demo":
        return _run_demo()

    if args.command == "pack":
        if args.rl:
            policy_path = Path(args.policy_file) if args.policy_file else (Path.home() / ".filebin" / "policy.json")
            res, action, reward = pack_with_rl(args.inputs, args.output, policy_path=policy_path)
            _print_stats(res.stats, f"Packed (RL: {action.name}, reward={reward:.4f}) -> {args.output}")
        else:
            res = pack_files(
                args.inputs,
                args.output,
                window_size=args.window,
                min_match=args.min_match,
                smart_unwrap=not args.no_unwrap,
            )
            _print_stats(res.stats, f"Packed -> {args.output}")
        return 0

    if args.command == "policy":
        policy_path = Path(args.policy_file) if args.policy_file else (Path.home() / ".filebin" / "policy.json")
        bandit = ContextualBanditPolicy(policy_path=policy_path)
        print(f"=== RL Contextual Bandit Policy ({policy_path}) ===")
        for action in bandit.actions:
            pulls = bandit.pulls.get(action.name, 0)
            print(
                f"  {action.name:16s} | window={action.window_size:2d}, min_match={action.min_match:2d}, "
                f"unwrap={str(action.smart_unwrap):5s} | pulls={pulls}"
            )
        return 0

    if args.command == "optimize":
        res, best_name, table = optimize_pack(
            args.inputs,
            args.output,
            allow_pool_lzma=not args.zero_decode_only,
        )
        print("=== Strategy Search Comparison ===")
        raw_total = max(1, res.stats.raw_total_bytes)
        for label, size_b, dt in table:
            pct = (1.0 - (size_b / raw_total)) * 100.0
            mark = " <-- BEST" if label == best_name else ""
            print(f"  {label:22s} | {size_b:9d} B | {pct:6.2f}% saved | {dt:.3f}s{mark}")
        _print_stats(res.stats, f"Optimized ({best_name}) -> {args.output}")
        return 0

    if args.command == "read":
        data = read_file_from_archive(args.archive, args.filename, verify=not args.no_verify)
        if args.out:
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_bytes(data)
            print(f"Read {len(data)} B -> {out_path}")
        else:
            sys.stdout.buffer.write(data)
        return 0

    if args.command == "unpack":
        written = unpack_archive(args.archive, args.output_dir, verify=not args.no_verify)
        print(f"Restored {len(written)} file(s) to {Path(args.output_dir).resolve()}")
        return 0

    if args.command == "inspect":
        stats, recipes = inspect_archive(args.archive)
        _print_stats(stats, f"Inspect -> {args.archive}")
        print("  Recipes:")
        for r in recipes:
            mode = _WRAP_LABELS.get(r.wrap_mode, str(r.wrap_mode))
            print(f"    - {r.name}: {r.original_size} B ({mode}, {len(r.spans)} span(s))")
        return 0

    if args.command == "drive":
        drv = VirtualDrive(args.drive_dir)
        if args.drive_cmd == "add":
            target = Path(args.target)
            if target.is_dir():
                added = drv.add_folder(target, universal=args.universal)
                print(f"Added {len(added)} file(s) to drive '{args.drive_dir}'")
            else:
                drv.add_bytes(target.name, target.read_bytes(), universal=args.universal)
                print(f"Added '{target.name}' to drive '{args.drive_dir}'")
            st = drv.stats()
            print(f"  Raw={st.raw_total_bytes} B | Pool={st.pool_bytes} B | Index={st.index_bytes} B | Saved={st.savings_pct:.2f}%")
            return 0
        if args.drive_cmd == "read":
            data = drv.read(args.name)
            if args.out:
                Path(args.out).write_bytes(data)
                print(f"Read {len(data)} B -> {args.out}")
            else:
                sys.stdout.buffer.write(data)
            return 0
        if args.drive_cmd == "modify":
            drv.modify(args.name, Path(args.source).read_bytes())
            print(f"Modified '{args.name}' (page table updated)")
            return 0
        if args.drive_cmd == "delete":
            drv.delete(args.name)
            print(f"Deleted '{args.name}' (refcounts decremented)")
            return 0
        if args.drive_cmd == "gc":
            freed = drv.gc()
            print(f"Garbage collected {freed} B from pool.bin")
            return 0
        if args.drive_cmd == "stats":
            st = drv.stats()
            print(f"=== VirtualDrive ({args.drive_dir}) ===")
            print(f"  Files              : {st.file_count}")
            print(f"  Raw total          : {st.raw_total_bytes} B")
            print(f"  Pool (pool.bin)    : {st.pool_bytes} B")
            print(f"  Page table (index) : {st.index_bytes} B")
            print(f"  Reclaimable (GC)   : {st.reclaimable_bytes} B")
            print(f"  Net space savings  : {st.savings_pct:.2f}%")
            return 0

    if args.command == "serve":
        run_server(args.drive_dir, host=args.host, port=args.port)
        return 0

    return 1

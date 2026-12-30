# File-Bin (`.fbin` / `VirtualDrive`)

**Inclusion-Exclusion Union-Pool Storage System with Zero-Decode Mapping, Format-Aware Unwrapping, RL Policy Selection, and an MMU-Style Virtual Drive**

File-Bin packs multiple files $A_1, A_2, \dots, A_n$ into a shared **Union Pool** ($A_1 \cup A_2 \cup \dots \cup A_n$) so shared byte sequences are stored **only once**, paired with a compact varint **Mapping Table** of `(offset, length)` pointers to reconstruct any file bit-for-bit.

Unlike traditional compression archives (`.zip`, `.tar.gz`, `.7z`) that require stream decompression to read a file, File-Bin's default **zero-decode** mode keeps the Union Pool raw and directly addressable: any individual file can be read via `seek + read` (or `mmap` + LRU TLB) using only its mapping pointers.

---

## Architecture & Modules

| Module | Purpose |
| :--- | :--- |
| `filebin/engine.py` | Core Union-Pool (`arena`) deduplicator (`FBIN` v2), bidirectional match extension, `optimize_pack` strategy searcher, and `pack` / `read` / `inspect` / `unpack` APIs. |
| `filebin/unwrap.py` | Format-aware, pack-time-verified **bit-exact** unwrappers for **PDF** (`FlateDecode`), **ZIP/DOCX/XLSX/PPTX/ODT/APK** (`DEFLATE`), and **PNG** (`IDAT` scanlines). |
| `filebin/policy.py` | OS-page / entropy feature extractor and online **LinUCB Contextual Bandit** (`--rl`) that selects file ordering, unwrapping, and match thresholds. |
| `filebin/drive.py` | **MMU-style On-Device `VirtualDrive`** with `FIDX` v2 delta-encoded varint page tables, segment `refcount` tracking, `mmap` + LRU TLB read cache, shingle similarity clustering, `modify`, `delete`, `gc`, and `--universal` per-segment LZMA2. |
| `filebin/cli.py` | Full CLI (`pack`, `optimize`, `read`, `inspect`, `unpack`, `policy`, `drive`, `demo`). |

---

## `.fbin` (v2) Binary Format

```text
+------------------+------------------------+------------------------+
| Header (14 B)    | Union Pool             | Mapping Table (varint) |
| magic: "FBIN"    | A1 ∪ A2 ∪ ... ∪ An     | file_count, names,     |
| version=2, flags | (raw zero-decode, or   | 16B BLAKE2b, wrap_mode,|
| arena_size (u64) |  LZMA2 if FLAG_POOL)   | wrap_meta, (off, len)  |
+------------------+------------------------+------------------------+
```

- `FLAG_MAP_ZLIB` (`1 << 0`): Mapping Table is `zlib`-compressed (Union Pool remains raw).
- `FLAG_POOL_LZMA` (`1 << 1`): Union Pool is `LZMA2`-compressed (used by `optimize` `solid_lzma_union` mode).

---

## Usage

Requires Python 3.10+ (zero external dependencies).

### 1. Single-File Archive (`.fbin`)

```powershell
# Run the built-in 50B+50B and multi-file scaling demo
python -m filebin demo

# Pack files or directories into one .fbin file
python -m filebin pack bundle.fbin file1.bin file2.bin ./my_folder

# Pack using the RL Contextual Bandit (auto-selects ordering, unwrapping, and thresholds)
python -m filebin pack bundle.fbin file1.bin file2.bin ./my_folder --rl

# Search all candidate strategies on a folder and save the smallest archive
python -m filebin optimize best.fbin ./my_folder

# Inspect learned RL Contextual Bandit statistics
python -m filebin policy

# Inspect archive stats and per-file mapping spans (reads header + mapping only)
python -m filebin inspect bundle.fbin

# Directly read a single file using only its mapping pointers
python -m filebin read bundle.fbin file2.bin -o restored_file2.bin

# Restore and BLAKE2b-verify all files
python -m filebin unpack bundle.fbin ./restored_dir
```

### 2. MMU-Style On-Device `VirtualDrive`

```powershell
# Add a folder (clusters similar files automatically via shingle sketches)
python -m filebin drive add ./my_drive ./my_folder

# Optional: enable per-segment LZMA2 compression when smaller (--universal)
python -m filebin drive add ./my_drive ./my_folder --universal

# Zero-calculation direct read (uses LRU TLB + mmap)
python -m filebin drive read ./my_drive my_folder/file1.txt -o restored.txt

# Modify a single file (recalculates only that file's page table & refcounts)
python -m filebin drive modify ./my_drive my_folder/file1.txt ./updated_file1.txt

# Delete a file (decrements refcounts) and reclaim unreferenced bytes
python -m filebin drive delete ./my_drive my_folder/file1.txt
python -m filebin drive gc ./my_drive

# Show storage, page table, and reclaimable GC stats
python -m filebin drive stats ./my_drive
```

### Running Tests

```powershell
python -m unittest discover -s tests -v
```

---

## Research & Prior Art Credits

File-Bin is a clean-room implementation of the Inclusion-Exclusion Union-Pool + zero-decode mapping architecture, informed by foundational storage systems research:

- **Venti** — Sean Quinlan & Sean Dorward, *"Venti: A New Approach to Archival Storage"* (Bell Labs / USENIX FAST): Content-addressed block pooling where identical data is stored once and files are represented as pointer lists.
- **FastCDC** — Wen Xia et al., *"FastCDC: a Fast and Efficient Content-Defined Chunking Approach for Data Deduplication"* (USENIX ATC '16 / IEEE TPDS): Fast rolling-hash boundary/substring detection across shifted file contents.
- **EROFS** — Xiang Gao et al., *"EROFS: A Compression-friendly Readonly File System for Resource-scarce Devices"* (USENIX ATC): Chunk-mapped read-only storage enabling zero-copy direct access without full-archive decompression.
- **VCDIFF (IETF RFC 3284)** — David G. Korn & Kiem-Phong Vo: `COPY(offset, length)` + `ADD` delta encoding against a shared source dictionary.
- **Lepton** — Daniel Reiter Horn et al., *"The Design, Implementation, and Deployment of a System to Transparently Compress Hundreds of Petabytes of Image Files for a File-Storage Service"* (USENIX NSDI '17, `arXiv:1704.06192`): Bit-exact container stream recompression.
- **Zstandard COVER** — Yann Collet / Meta: Cross-file dictionary training for small and structured files.

"""Unit and round-trip tests for File-Bin."""

from __future__ import annotations

import io
import os
import struct
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path

from filebin import (
    VirtualDrive,
    inspect_archive,
    optimize_pack,
    pack_bytes_map,
    pack_files,
    pack_with_rl,
    read_file_from_archive,
    unpack_archive,
    unpack_to_bytes_map,
)
from filebin.policy import ContextualBanditPolicy, extract_batch_features, order_files_for_union_pool, shannon_entropy
from filebin.unwrap import WRAP_BINARY_BCJ, WRAP_PDF_FLATE, WRAP_PNG_IDAT, WRAP_ZIP_CONTAINER


def _make_synthetic_pe(code_bytes: bytes) -> bytes:
    """Build a minimal valid PE header with 1 executable .text section."""
    dos = bytearray(64)
    dos[0:2] = b"MZ"
    struct.pack_into("<I", dos, 0x3C, 64)
    pe = bytearray(24 + 40)
    pe[0:4] = b"PE\x00\x00"
    struct.pack_into("<H", pe, 6, 1)    # NumberOfSections = 1
    struct.pack_into("<H", pe, 20, 0)   # SizeOfOptionalHeader = 0
    sec_off = 24
    pe[sec_off : sec_off + 8] = b".text\x00\x00\x00"
    code_ptr = 64 + len(pe)
    struct.pack_into("<II", pe, sec_off + 16, len(code_bytes), code_ptr)
    struct.pack_into("<I", pe, sec_off + 36, 0x60000020)  # CNT_CODE | MEM_EXECUTE | MEM_READ
    return bytes(dos) + bytes(pe) + code_bytes


def _make_synthetic_pdf(stream_payload: bytes, title: bytes) -> bytes:
    comp = zlib.compress(stream_payload, level=6)
    return (
        b"%PDF-1.4\n1 0 obj\n<< /Title (" + title + b") >>\nendobj\n"
        b"2 0 obj\n<< /Length " + str(len(comp)).encode() + b" /Filter /FlateDecode >>\n"
        b"stream\n" + comp + b"\nendstream\nendobj\n%%EOF\n"
    )


def _make_synthetic_docx(xml_body: bytes, doc_id: bytes) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.writestr("word/document.xml", xml_body + b"<id>" + doc_id + b"</id>")
        zf.writestr("[Content_Types].xml", b"<Types><Default Extension='xml' ContentType='application/xml'/></Types>")
    return buf.getvalue()


def _make_synthetic_png(scanlines: bytes) -> bytes:
    def _chunk(ctype: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(ctype + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + ctype + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", 16, 16, 8, 2, 0, 0, 0)
    idat = zlib.compress(scanlines, level=6)
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


class TestFileBin(unittest.TestCase):
    def test_exact_50b_plus_50b_30b_shared_inclusion_exclusion(self) -> None:
        shared_30b = b"SHARED_DATA_BLOCK_30_BYTES_!!!"
        self.assertEqual(len(shared_30b), 30)
        file_a = b"ALPHA_0001" + shared_30b + b"OMEGA_0001"
        file_b = b"BRAVO_0002" + shared_30b + b"ZULU__0002"
        self.assertEqual(len(file_a), 50)
        self.assertEqual(len(file_b), 50)

        res = pack_bytes_map([("a.bin", file_a), ("b.bin", file_b)])
        self.assertEqual(res.stats.raw_total_bytes, 100)
        self.assertEqual(res.stats.union_pool_bytes, 70)
        self.assertEqual(res.stats.dedup_saved_bytes, 30)

        restored = unpack_to_bytes_map(res.archive_bytes, verify=True)
        self.assertEqual(restored["a.bin"], file_a)
        self.assertEqual(restored["b.bin"], file_b)

    def test_pdf_flate_unwrap_and_bit_exact_restore(self) -> None:
        shared_text = b"BT /F1 12 Tf 72 720 Td (Differential Equations Lecture Notes Shared Block) Tj ET\n" * 12
        pdf1 = _make_synthetic_pdf(shared_text + b"(Chapter 1) Tj", b"Doc1")
        pdf2 = _make_synthetic_pdf(shared_text + b"(Chapter 2) Tj", b"Doc2")

        res = pack_bytes_map([("doc1.pdf", pdf1), ("doc2.pdf", pdf2)])
        self.assertEqual(res.recipes[0].wrap_mode, WRAP_PDF_FLATE)
        self.assertEqual(res.recipes[1].wrap_mode, WRAP_PDF_FLATE)
        self.assertGreater(res.stats.dedup_saved_bytes, 500)

        restored = unpack_to_bytes_map(res.archive_bytes, verify=True)
        self.assertEqual(restored["doc1.pdf"], pdf1)
        self.assertEqual(restored["doc2.pdf"], pdf2)

    def test_docx_zip_unwrap_and_bit_exact_restore(self) -> None:
        shared_xml = b"<w:p><w:r><w:t>Shared Enterprise Contract Clause Text </w:t></w:r></w:p>" * 15
        docx1 = _make_synthetic_docx(shared_xml, b"CLIENT_A")
        docx2 = _make_synthetic_docx(shared_xml, b"CLIENT_B")

        res = pack_bytes_map([("a.docx", docx1), ("b.docx", docx2)])
        self.assertEqual(res.recipes[0].wrap_mode, WRAP_ZIP_CONTAINER)
        self.assertEqual(res.recipes[1].wrap_mode, WRAP_ZIP_CONTAINER)
        self.assertGreater(res.stats.dedup_saved_bytes, 500)

        restored = unpack_to_bytes_map(res.archive_bytes, verify=True)
        self.assertEqual(restored["a.docx"], docx1)
        self.assertEqual(restored["b.docx"], docx2)

    def test_png_idat_unwrap_and_bit_exact_restore(self) -> None:
        shared_rows = (b"\x00" + b"\xAB\xCD\xEF" * 16) * 14
        png1 = _make_synthetic_png(shared_rows + (b"\x00" + b"\x11\x22\x33" * 16) * 2)
        png2 = _make_synthetic_png(shared_rows + (b"\x00" + b"\x44\x55\x66" * 16) * 2)

        res = pack_bytes_map([("img1.png", png1), ("img2.png", png2)])
        self.assertEqual(res.recipes[0].wrap_mode, WRAP_PNG_IDAT)
        self.assertEqual(res.recipes[1].wrap_mode, WRAP_PNG_IDAT)
        self.assertGreater(res.stats.dedup_saved_bytes, 300)

        restored = unpack_to_bytes_map(res.archive_bytes, verify=True)
        self.assertEqual(restored["img1.png"], png1)
        self.assertEqual(restored["img2.png"], png2)

    def test_direct_seek_read_single_file_without_unpacking_all(self) -> None:
        files = [
            ("first.bin", b"HEADER_COMMON_BLOCK_" + b"ALPHA_1111111111"),
            ("second.bin", b"HEADER_COMMON_BLOCK_" + b"BETA_22222222222"),
            ("third.bin", b"HEADER_COMMON_BLOCK_" + b"GAMMA_3333333333"),
        ]
        res = pack_bytes_map(files)
        with tempfile.TemporaryDirectory() as tmpdir:
            arc = Path(tmpdir) / "bundle.fbin"
            arc.write_bytes(res.archive_bytes)

            stats, recipes = inspect_archive(arc)
            self.assertEqual(stats.file_count, 3)
            self.assertEqual(len(recipes), 3)

            got = read_file_from_archive(arc, "second.bin", verify=True)
            self.assertEqual(got, files[1][1])

            with self.assertRaises(KeyError):
                read_file_from_archive(arc, "missing.bin")

    def test_empty_and_identical_files(self) -> None:
        payload = b"IDENTICAL_CONTENT_BLOCK_1234567890"
        res = pack_bytes_map([
            ("empty.txt", b""),
            ("copy1.bin", payload),
            ("copy2.bin", payload),
            ("copy3.bin", payload),
        ])
        self.assertEqual(res.stats.union_pool_bytes, len(payload))
        restored = unpack_to_bytes_map(res.archive_bytes, verify=True)
        self.assertEqual(restored["empty.txt"], b"")
        self.assertEqual(restored["copy1.bin"], payload)
        self.assertEqual(restored["copy2.bin"], payload)
        self.assertEqual(restored["copy3.bin"], payload)

    def test_binary_random_data_roundtrip(self) -> None:
        rng_a = os.urandom(512)
        rng_b = rng_a[:200] + os.urandom(128) + rng_a[300:]
        res = pack_bytes_map([("r1.bin", rng_a), ("r2.bin", rng_b)])
        self.assertLess(res.stats.union_pool_bytes, len(rng_a) + len(rng_b))
        restored = unpack_to_bytes_map(res.archive_bytes, verify=True)
        self.assertEqual(restored["r1.bin"], rng_a)
        self.assertEqual(restored["r2.bin"], rng_b)

    def test_disk_pack_and_unpack_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            src = root / "src_data"
            src.mkdir()
            (src / "one.txt").write_bytes(b"COMMON_PREFIX_1234567890_ONE")
            (src / "two.txt").write_bytes(b"COMMON_PREFIX_1234567890_TWO")

            arc = root / "out.fbin"
            pack_res = pack_files([src], arc)
            self.assertGreater(pack_res.stats.dedup_saved_bytes, 0)

            out_dir = root / "restored"
            written = unpack_archive(arc, out_dir, verify=True)
            self.assertEqual(len(written), 2)
            self.assertEqual((out_dir / "src_data/one.txt").read_bytes(), (src / "one.txt").read_bytes())
            self.assertEqual((out_dir / "src_data/two.txt").read_bytes(), (src / "two.txt").read_bytes())

    def test_tamper_detection_fails_integrity_check(self) -> None:
        res = pack_bytes_map([("a.bin", b"HELLO_WORLD_1234567890")])
        tampered = bytearray(res.archive_bytes)
        tampered[14] ^= 0xFF
        with self.assertRaises(ValueError):
            unpack_to_bytes_map(bytes(tampered), verify=True)

    def test_rl_contextual_bandit_and_ordering(self) -> None:
        # Verify Shannon entropy & ordering puts lower-entropy anchor first
        low_ent = b"AAAA_SHARED_TEMPLATE_BLOCK_" * 20
        high_ent = os.urandom(540)
        ordered = order_files_for_union_pool([("rand.bin", high_ent), ("tmpl.txt", low_ent)])
        self.assertEqual(ordered[0][0], "tmpl.txt")
        self.assertLess(shannon_entropy(low_ent), shannon_entropy(high_ent))

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "a.txt").write_bytes(low_ent + b"_ONE")
            (root / "b.txt").write_bytes(low_ent + b"_TWO")
            arc = root / "rl.fbin"
            pol = root / "policy.json"

            res, action, reward = pack_with_rl([root / "a.txt", root / "b.txt"], arc, policy_path=pol)
            self.assertTrue(pol.exists())
            self.assertGreater(res.stats.dedup_saved_bytes, 400)
            self.assertGreater(reward, 0.0)

            bandit = ContextualBanditPolicy(policy_path=pol)
            self.assertEqual(bandit.pulls[action.name], 1)
            features = extract_batch_features([("a.txt", low_ent), ("b.txt", low_ent)])
            self.assertEqual(len(features), 7)

            out_dir = root / "out"
            unpack_archive(arc, out_dir, verify=True)
            self.assertEqual((out_dir / "a.txt").read_bytes(), low_ent + b"_ONE")
            self.assertEqual((out_dir / "b.txt").read_bytes(), low_ent + b"_TWO")

    def test_virtual_drive_mmu_read_modify_delete_gc(self) -> None:
        shared = b"SHARED_MMU_PAGE_4096_SIMILAR_DATA_" * 10
        v1 = b"HEADER_1_" + shared + b"_TAIL_1"
        v2 = b"HEADER_2_" + shared + b"_TAIL_2"

        with tempfile.TemporaryDirectory() as tmpdir:
            drv = VirtualDrive(Path(tmpdir) / "my_drive")
            drv.add_bytes("f1.bin", v1)
            drv.add_bytes("f2.bin", v2)

            # Zero-calculation direct read
            self.assertEqual(drv.read("f1.bin"), v1)
            self.assertEqual(drv.read("f2.bin"), v2)
            st_before = drv.stats()
            self.assertLess(st_before.pool_bytes, len(v1) + len(v2))

            # Modify f2 -> recalculates only f2, f1 stays intact
            v2_new = b"HEADER_2_" + shared + b"_MODIFIED_TAIL_2"
            drv.modify("f2.bin", v2_new)
            self.assertEqual(drv.read("f1.bin"), v1)
            self.assertEqual(drv.read("f2.bin"), v2_new)
            self.assertGreater(drv.stats().reclaimable_bytes, 0)

            # Delete f1 -> refcount decremented, gc reclaims unreferenced bytes
            drv.delete("f1.bin")
            freed = drv.gc()
            self.assertGreater(freed, 0)
            self.assertEqual(drv.read("f2.bin"), v2_new)
            with self.assertRaises(KeyError):
                drv.read("f1.bin")

    def test_virtual_drive_mixed_folder_clustering_and_tlb_cache(self) -> None:
        # Realistic shared payloads (varied bytes so zlib doesn't collapse 15x on toy strings)
        shared_pdf = b"BT /F1 12 Tf " + os.urandom(1500) + b" ET\n"
        shared_xml = b"<w:p><w:r><w:t>" + os.urandom(1500).hex().encode() + b"</w:t></w:r></w:p>"
        shared_png = (b"\x00" + os.urandom(48)) * 14

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            mix = root / "mixed_folder"
            mix.mkdir()
            for i in range(4):
                (mix / f"doc_{i}.pdf").write_bytes(_make_synthetic_pdf(shared_pdf + f"P{i}".encode(), f"P{i}".encode()))
                (mix / f"word_{i}.docx").write_bytes(_make_synthetic_docx(shared_xml, f"D{i}".encode()))
                (mix / f"img_{i}.png").write_bytes(_make_synthetic_png(shared_png + (b"\x00" + os.urandom(48)) * 2))
            (mix / "noise.bin").write_bytes(os.urandom(256))

            drv = VirtualDrive(root / "drive")
            added = drv.add_folder(mix)
            self.assertEqual(len(added), 13)
            st = drv.stats()
            self.assertGreater(st.savings_pct, 20.0)

            # First read populates TLB, second read hits TLB
            for child in sorted(mix.iterdir()):
                rel = f"mixed_folder/{child.name}"
                self.assertEqual(drv.read(rel), child.read_bytes())
                self.assertEqual(drv.read(rel), child.read_bytes())
            self.assertGreater(len(drv._tlb), 0)

            # Re-open drive from disk to verify persistence of FIDX v1
            drv2 = VirtualDrive(root / "drive")
            self.assertEqual(drv2.read("mixed_folder/doc_0.pdf"), (mix / "doc_0.pdf").read_bytes())
            self.assertEqual(drv2.read("mixed_folder/word_1.docx"), (mix / "word_1.docx").read_bytes())
            self.assertEqual(drv2.read("mixed_folder/img_2.png"), (mix / "img_2.png").read_bytes())

    def test_virtual_drive_universal_lzma_mode(self) -> None:
        text_a = (b"Universal LZMA2 + Union Pool segment test line.\n" * 60) + b"UNIQUE_A"
        text_b = (b"Universal LZMA2 + Union Pool segment test line.\n" * 60) + b"UNIQUE_B"
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            drv = VirtualDrive(root / "udrive")
            drv.add_bytes("a.txt", text_a, universal=True)
            drv.add_bytes("b.txt", text_b, universal=True)
            st = drv.stats()
            self.assertGreater(st.savings_pct, 80.0)

            drv2 = VirtualDrive(root / "udrive")
            self.assertEqual(drv2.read("a.txt"), text_a)
            self.assertEqual(drv2.read("b.txt"), text_b)

    def test_optimize_pack_searches_strategies_and_restores(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            src = root / "folder"
            src.mkdir()
            for i in range(4):
                (src / f"f{i}.txt").write_bytes((b"Shared template data line.\n" * 40) + f"ID_{i}".encode())
            arc = root / "opt.fbin"
            res, best_name, table = optimize_pack([src], arc, allow_pool_lzma=True)
            self.assertEqual(len(table), 4)
            self.assertEqual(best_name, "solid_lzma_union")
            self.assertGreater(res.stats.space_savings_pct, 85.0)

            got = read_file_from_archive(arc, "folder/f2.txt", verify=True)
            self.assertEqual(got, (src / "f2.txt").read_bytes())

            out_dir = root / "out"
            unpack_archive(arc, out_dir, verify=True)
            self.assertEqual((out_dir / "folder/f0.txt").read_bytes(), (src / "f0.txt").read_bytes())

    def test_pe_binary_bcj_dissector_and_virtual_drive(self) -> None:
        # Build two PE binaries with E8 CALL instructions to the same target address
        # at shifted code offsets so raw bytes differ, but BCJ-normalized bytes match!
        code1 = bytearray()
        code2 = bytearray(b"\x90" * 16)  # shifted by +16 bytes
        target_addr = 0x2000
        for i in range(40):
            pos1 = len(code1)
            code1.append(0xE8)
            code1.extend(struct.pack("<i", target_addr - (pos1 + 5)))
            code1.extend(b"\x48\x83\xC4\x28")  # add rsp, 0x28

            pos2 = len(code2)
            code2.append(0xE8)
            code2.extend(struct.pack("<i", target_addr - (pos2 + 5)))
            code2.extend(b"\x48\x83\xC4\x28")

        exe1 = _make_synthetic_pe(bytes(code1))
        exe2 = _make_synthetic_pe(bytes(code2))

        res_raw = pack_bytes_map([("a.exe", exe1), ("b.exe", exe2)], smart_unwrap=False)
        res_bcj = pack_bytes_map([("a.exe", exe1), ("b.exe", exe2)], smart_unwrap=True)
        self.assertEqual(res_bcj.recipes[0].wrap_mode, WRAP_BINARY_BCJ)
        self.assertEqual(res_bcj.recipes[1].wrap_mode, WRAP_BINARY_BCJ)
        self.assertGreater(res_bcj.stats.dedup_saved_bytes, res_raw.stats.dedup_saved_bytes)

        with tempfile.TemporaryDirectory() as tmpdir:
            drv = VirtualDrive(Path(tmpdir) / "exe_drive")
            drv.add_bytes("a.exe", exe1)
            drv.add_bytes("b.exe", exe2)
            self.assertEqual(drv.read("a.exe"), exe1)
            self.assertEqual(drv.read("b.exe"), exe2)
            drv.delete("a.exe")
            drv.gc()
            self.assertEqual(drv.read("b.exe"), exe2)


if __name__ == "__main__":
    unittest.main()

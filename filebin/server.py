"""Local HTTP JSON bridge for the File-Bin React Native Drive UI.

Uses Python's built-in http.server (zero external dependencies) to expose
VirtualDrive operations and strategy search (optimize_pack) over HTTP.
"""

from __future__ import annotations

import base64
import json
import os
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.parse import parse_qs, urlparse

from .drive import VirtualDrive
from .engine import optimize_pack


def _json_response(handler: BaseHTTPRequestHandler, status: int, payload: Dict[str, Any]) -> None:
    body = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
    handler.send_header("Access-Control-Allow-Headers", "Content-Type")
    handler.end_headers()
    handler.wfile.write(body)


def _read_json_body(handler: BaseHTTPRequestHandler) -> Dict[str, Any]:
    length = int(handler.headers.get("Content-Length", "0"))
    if length <= 0:
        return {}
    raw = handler.rfile.read(length)
    return json.loads(raw.decode("utf-8"))


def make_handler(drive: VirtualDrive) -> type[BaseHTTPRequestHandler]:
    """Create a request handler bound to a VirtualDrive instance."""

    class FileBinHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return  # Keep console output clean

        def do_OPTIONS(self) -> None:  # noqa: N802
            _json_response(self, HTTPStatus.NO_CONTENT, {})

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            if parsed.path == "/api/health":
                _json_response(self, HTTPStatus.OK, {"ok": True})
                return

            if parsed.path == "/api/stats":
                st = drive.stats()
                _json_response(
                    self,
                    HTTPStatus.OK,
                    {
                        "file_count": st.file_count,
                        "raw_total_bytes": st.raw_total_bytes,
                        "pool_bytes": st.pool_bytes,
                        "live_bytes": st.live_bytes,
                        "reclaimable_bytes": st.reclaimable_bytes,
                        "index_bytes": st.index_bytes,
                        "savings_pct": round(st.savings_pct, 2),
                    },
                )
                return

            if parsed.path == "/api/files":
                items = [
                    {
                        "name": f.name,
                        "original_size": f.original_size,
                        "wrap_mode": f.wrap_mode,
                        "segment_count": len(f.segment_ids),
                        "digest": f.digest_hex,
                    }
                    for f in drive.files.values()
                ]
                _json_response(self, HTTPStatus.OK, {"files": items})
                return

            if parsed.path == "/api/read":
                qs = parse_qs(parsed.query)
                name = (qs.get("name") or [""])[0]
                if not name:
                    _json_response(self, HTTPStatus.BAD_REQUEST, {"error": "missing name"})
                    return
                try:
                    data = drive.read(name, verify=True)
                except KeyError as exc:
                    _json_response(self, HTTPStatus.NOT_FOUND, {"error": str(exc)})
                    return
                preview = ""
                try:
                    preview = data[:2048].decode("utf-8")
                except UnicodeDecodeError:
                    preview = f"<binary {len(data)} bytes>"
                _json_response(
                    self,
                    HTTPStatus.OK,
                    {
                        "name": name,
                        "size": len(data),
                        "preview": preview,
                        "base64": base64.b64encode(data).decode("ascii"),
                    },
                )
                return

            _json_response(self, HTTPStatus.NOT_FOUND, {"error": "not found"})

        def do_POST(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            body = _read_json_body(self)

            if parsed.path == "/api/add":
                name = body.get("name")
                b64 = body.get("base64")
                universal = bool(body.get("universal", False))
                if not name or b64 is None:
                    _json_response(self, HTTPStatus.BAD_REQUEST, {"error": "name and base64 required"})
                    return
                data = base64.b64decode(b64)
                entry = drive.add_bytes(name, data, universal=universal)
                _json_response(
                    self,
                    HTTPStatus.OK,
                    {"name": entry.name, "original_size": entry.original_size, "segments": len(entry.segment_ids)},
                )
                return

            if parsed.path == "/api/add-folder":
                folder = body.get("folder")
                universal = bool(body.get("universal", False))
                if not folder or not Path(folder).exists():
                    _json_response(self, HTTPStatus.BAD_REQUEST, {"error": "valid folder path required"})
                    return
                added = drive.add_folder(folder, universal=universal)
                st = drive.stats()
                _json_response(
                    self,
                    HTTPStatus.OK,
                    {"added": len(added), "savings_pct": round(st.savings_pct, 2)},
                )
                return

            if parsed.path == "/api/modify":
                name = body.get("name")
                b64 = body.get("base64")
                if not name or b64 is None:
                    _json_response(self, HTTPStatus.BAD_REQUEST, {"error": "name and base64 required"})
                    return
                try:
                    entry = drive.modify(name, base64.b64decode(b64))
                except KeyError as exc:
                    _json_response(self, HTTPStatus.NOT_FOUND, {"error": str(exc)})
                    return
                _json_response(self, HTTPStatus.OK, {"name": entry.name, "original_size": entry.original_size})
                return

            if parsed.path == "/api/delete":
                name = body.get("name")
                if not name:
                    _json_response(self, HTTPStatus.BAD_REQUEST, {"error": "name required"})
                    return
                try:
                    drive.delete(name)
                except KeyError as exc:
                    _json_response(self, HTTPStatus.NOT_FOUND, {"error": str(exc)})
                    return
                _json_response(self, HTTPStatus.OK, {"deleted": name})
                return

            if parsed.path == "/api/gc":
                freed = drive.gc()
                _json_response(self, HTTPStatus.OK, {"freed_bytes": freed})
                return

            if parsed.path == "/api/optimize":
                folder = body.get("folder")
                allow_lzma = bool(body.get("allow_pool_lzma", True))
                if not folder or not Path(folder).exists():
                    _json_response(self, HTTPStatus.BAD_REQUEST, {"error": "valid folder path required"})
                    return
                tmp_out = drive.root / ".last_optimize_preview.fbin"
                res, best_name, table = optimize_pack([folder], tmp_out, allow_pool_lzma=allow_lzma)
                raw_total = max(1, res.stats.raw_total_bytes)
                strategies = [
                    {
                        "name": label,
                        "archive_bytes": size_b,
                        "saved_bytes": max(0, res.stats.raw_total_bytes - size_b),
                        "savings_pct": round((1.0 - (size_b / raw_total)) * 100.0, 2),
                        "seconds": round(dt, 3),
                        "is_optimal": label == best_name,
                    }
                    for label, size_b, dt in table
                ]
                _json_response(
                    self,
                    HTTPStatus.OK,
                    {
                        "raw_total_bytes": res.stats.raw_total_bytes,
                        "file_count": res.stats.file_count,
                        "optimal_strategy": best_name,
                        "optimal_bytes": res.stats.archive_bytes,
                        "optimal_saved_bytes": max(0, res.stats.raw_total_bytes - res.stats.archive_bytes),
                        "optimal_savings_pct": round(res.stats.space_savings_pct, 2),
                        "strategies": strategies,
                    },
                )
                return

            _json_response(self, HTTPStatus.NOT_FOUND, {"error": "not found"})

    return FileBinHandler


def run_server(drive_dir: str | os.PathLike[str], host: str = "127.0.0.1", port: int = 8787) -> None:
    """Start the local HTTP bridge for the File-Bin Drive UI."""
    drive = VirtualDrive(drive_dir)
    server = ThreadingHTTPServer((host, port), make_handler(drive))
    print(f"File-Bin Drive API listening on http://{host}:{port} (drive={Path(drive_dir).resolve()})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()

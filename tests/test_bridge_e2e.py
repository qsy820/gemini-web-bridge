#!/usr/bin/env python3
"""
End-to-end automated verification for gemini-web-bridge.
Validates:
1. Security: missing/wrong token rejected (401), untrusted web Origin rejected (403),
   chrome-extension:// Origin allowed with CORS + PNA headers.
2. Token auto-sync into extension/config.js.
3. Long-poll worker claim + heartbeat + input attachment round-trip.
4. Direct binary artifact upload (image), chunked upload (blob video),
   and local-file ingest (chrome.downloads fallback for MSE videos).
5. Completion with Markdown + fenced code block extraction (HTML CG animation).
6. CLI end-to-end execution (`bridge_cli.py status` and `bridge_cli.py submit --wait`).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

import bridge_server  # noqa: E402


def http_req(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    data: bytes | None = None,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers), exc.read()


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="gbridge_test_") as tmp:
        tmp_dir = Path(tmp)
        outputs_dir = tmp_dir / "outputs"
        token_file = tmp_dir / "bridge_token.txt"
        ext_dir = tmp_dir / "ext"
        ext_dir.mkdir()
        ext_config = ext_dir / "config.js"

        server, state = bridge_server.create_server(
            host="127.0.0.1",
            port=0,  # OS-assigned ephemeral free port
            outputs_dir=outputs_dir,
            token_file=token_file,
            ext_config_file=ext_config,
        )
        # Allow ingesting from temp dir during test
        state.allowed_ingest_roots.append(tmp_dir.resolve())

        port = server.server_address[1]
        base_url = f"http://127.0.0.1:{port}"
        token = state.token

        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        try:
            # 1. Verify config.js sync
            cfg_txt = ext_config.read_text(encoding="utf-8")
            assert token in cfg_txt, "Token was not synced to extension/config.js"

            # 2. Security & hardened input validation checks
            code, _, _ = http_req(f"{base_url}/health")
            assert code == 200, f"/health expected 200, got {code}"

            code, _, _ = http_req(f"{base_url}/api/status")
            assert code == 401, f"Missing token expected 401, got {code}"

            code, _, _ = http_req(
                f"{base_url}/api/status",
                headers={"X-Bridge-Token": token, "Origin": "https://evil.example"},
            )
            assert code == 403, f"Untrusted origin expected 403, got {code}"

            code, hdrs, _ = http_req(
                f"{base_url}/api/status",
                headers={"X-Bridge-Token": token, "Origin": "chrome-extension://abcdefghijklmnop"},
            )
            assert code == 200, f"Extension origin expected 200, got {code}"
            assert hdrs.get("Access-Control-Allow-Private-Network") == "true", "Missing PNA header"

            auth_headers = {"X-Bridge-Token": token}
            code_bad1, _, _ = http_req(f"{base_url}/api/tasks?limit=notanumber", headers=auth_headers)
            assert code_bad1 == 400, f"Invalid limit expected 400, got {code_bad1}"

            code_bad2, _, _ = http_req(f"{base_url}/api/worker/poll?timeout=nan", headers=auth_headers)
            assert code_bad2 == 400, f"NaN timeout expected 400, got {code_bad2}"

            code_bad3, _, _ = http_req(f"{base_url}/api/worker/poll?timeout=inf", headers=auth_headers)
            assert code_bad3 == 400, f"Inf timeout expected 400, got {code_bad3}"

            # 3. Create reference attachment + simulated downloaded Veo video file
            ref_img = tmp_dir / "ref_keyframe.png"
            ref_bytes = b"\x89PNG\r\n\x1a\n" + b"FAKE_REF_PNG_PAYLOAD" * 8
            ref_img.write_bytes(ref_bytes)

            dl_video = tmp_dir / "veo_native_download.mp4"
            dl_video_bytes = b"\x00\x00\x00\x18ftypmp42" + b"VEOCGVIDEO" * 64
            dl_video.write_bytes(dl_video_bytes)

            # 4. Simulated Edge extension worker thread (long-poll -> upload artifacts -> complete)
            worker_errors: list[str] = []

            def fake_edge_worker() -> None:
                try:
                    ext_headers = {
                        "X-Bridge-Token": token,
                        "Origin": "chrome-extension://testworkerid",
                    }
                    code_p, _, body_p = http_req(
                        f"{base_url}/api/worker/poll?timeout=10&tab_url=https://gemini.google.com/app&tab_id=42",
                        headers=ext_headers,
                    )
                    assert code_p == 200
                    task = json.loads(body_p.decode("utf-8"))["task"]
                    assert task is not None, "Worker did not receive queued task"
                    tid = task["id"]

                    # Verify input attachment round-trip
                    code_in, _, in_raw = http_req(f"{base_url}/api/tasks/{tid}/input/0", headers=ext_headers)
                    assert code_in == 200 and in_raw == ref_bytes, "Input attachment mismatch"

                    # Send heartbeat
                    hb_payload = json.dumps({"progress": "Generating CG animation..."}).encode("utf-8")
                    code_hb, _, _ = http_req(
                        f"{base_url}/api/tasks/{tid}/heartbeat",
                        method="POST",
                        headers={**ext_headers, "Content-Type": "application/json"},
                        data=hb_payload,
                    )
                    assert code_hb == 200

                    # Upload Artifact 1: Direct binary image
                    img_bytes = b"\x89PNG\r\n\x1a\n" + b"GENERATED_IMAGE_DATA" * 16
                    code_a1, _, _ = http_req(
                        f"{base_url}/api/tasks/{tid}/artifact",
                        method="POST",
                        headers={
                            **ext_headers,
                            "Content-Type": "application/octet-stream",
                            "X-Filename": "image_01.png",
                            "X-Mime-Type": "image/png",
                            "X-Kind": "image",
                        },
                        data=img_bytes,
                    )
                    assert code_a1 == 200

                    # Upload Artifact 2: Chunked blob upload (2 chunks)
                    chunk_part1 = b"BLOB_VIDEO_PART_1_" * 10
                    chunk_part2 = b"BLOB_VIDEO_PART_2_" * 10
                    for idx, part in enumerate([chunk_part1, chunk_part2]):
                        code_ck, _, body_ck = http_req(
                            f"{base_url}/api/tasks/{tid}/artifact-chunk",
                            method="POST",
                            headers={
                                **ext_headers,
                                "Content-Type": "application/octet-stream",
                                "X-Upload-Id": "up_test_001",
                                "X-Chunk-Index": str(idx),
                                "X-Total-Chunks": "2",
                                "X-Filename": "blob_clip.mp4",
                                "X-Mime-Type": "video/mp4",
                                "X-Kind": "video",
                            },
                            data=part,
                        )
                        assert code_ck == 200, f"Chunk {idx} failed: {body_ck}"

                    # Upload Artifact 3: Native chrome.downloads local file ingest
                    ing_payload = json.dumps(
                        {"source_path": str(dl_video), "kind": "video", "filename": "veo_final.mp4"}
                    ).encode("utf-8")
                    code_ing, _, _ = http_req(
                        f"{base_url}/api/tasks/{tid}/ingest-local-file",
                        method="POST",
                        headers={**ext_headers, "Content-Type": "application/json"},
                        data=ing_payload,
                    )
                    assert code_ing == 200

                    # Complete task with text + embedded HTML CG code block
                    done_payload = json.dumps(
                        {
                            "ok": True,
                            "response_text": "已生成图片与 CG 动画。\n\n```html\n<!doctype html><html><body><canvas id='cg'></canvas></body></html>\n```",
                            "logs": ["Saved 3 media artifacts."],
                        }
                    ).encode("utf-8")
                    code_dn, _, _ = http_req(
                        f"{base_url}/api/tasks/{tid}/complete",
                        method="POST",
                        headers={**ext_headers, "Content-Type": "application/json"},
                        data=done_payload,
                    )
                    assert code_dn == 200
                except Exception as exc:
                    worker_errors.append(f"{type(exc).__name__}: {exc}")

            worker_t = threading.Thread(target=fake_edge_worker, daemon=True)
            worker_t.start()
            time.sleep(0.25)  # Let long-poll connect before CLI submits

            # 5. Invoke real bridge_cli.py submit --wait
            cli_cmd = [
                sys.executable,
                str(ROOT / "server" / "bridge_cli.py"),
                "--url",
                base_url,
                "--token",
                token,
                "submit",
                "--mode",
                "video",
                "--prompt",
                "赛博星环雨夜CG动画",
                "--attach",
                str(ref_img),
                "--wait",
                "--quiet",
            ]
            proc = subprocess.run(cli_cmd, capture_output=True, text=True, check=False, timeout=20)
            worker_t.join(timeout=10)

            assert not worker_errors, f"Worker failed: {worker_errors}"
            assert proc.returncode == 0, f"CLI exited {proc.returncode}: {proc.stderr}\n{proc.stdout}"

            result = json.loads(proc.stdout)
            assert result["status"] == "completed", f"Unexpected status: {result}"
            assert len(result["artifacts"]) == 3, f"Expected 3 artifacts, got {len(result['artifacts'])}"
            assert len(result["code_files"]) == 1, f"Expected 1 extracted code file, got {result['code_files']}"

            # Verify every reported path actually exists on disk with exact content
            for art in result["artifacts"]:
                p = Path(art["path"])
                assert p.is_file() and p.stat().st_size == art["size_bytes"], f"Missing/corrupt artifact: {p}"
            assert Path(result["artifacts"][1]["path"]).read_bytes() == (
                b"BLOB_VIDEO_PART_1_" * 10 + b"BLOB_VIDEO_PART_2_" * 10
            )
            assert Path(result["artifacts"][2]["path"]).read_bytes() == dl_video_bytes
            assert Path(result["code_files"][0]["path"]).suffix == ".html"
            assert Path(result["response_markdown_path"]).is_file()
            assert Path(result["manifest_path"]).is_file()

            # 6. Check bridge_cli.py status reports worker online
            st_proc = subprocess.run(
                [sys.executable, str(ROOT / "server" / "bridge_cli.py"), "--url", base_url, "--token", token, "status"],
                capture_output=True,
                text=True,
                check=True,
                timeout=10,
            )
            st_json = json.loads(st_proc.stdout)
            assert st_json["worker"]["online"] is True
            assert st_json["counts"]["completed"] == 1

            # 7. Hardening tests: sensitive path block, chunk temp cleanup on cancel, stale reaper & bounded cache eviction
            sec_task = state.create_task({"action": "diagnose", "timeout_sec": 15})
            sec_tid = sec_task["id"]

            # 7a. Sensitive file ingest blocked (bridge_token.txt & config.js) even inside allowed tmp_dir
            tok_ing_code, _, _ = http_req(
                f"{base_url}/api/tasks/{sec_tid}/ingest-local-file",
                method="POST",
                headers={"X-Bridge-Token": token, "Content-Type": "application/json"},
                data=json.dumps({"source_path": str(token_file)}).encode("utf-8"),
            )
            assert tok_ing_code == 403, f"Expected 403 for bridge_token.txt ingest, got {tok_ing_code}"

            # 7b. Partial chunk upload temp folder is cleaned up on task cancel + total_chunks mismatch rejected
            c_hdr = {
                "X-Bridge-Token": token,
                "Content-Type": "application/octet-stream",
                "X-Upload-Id": "orphan_up_01",
                "X-Chunk-Index": "0",
                "X-Total-Chunks": "3",
                "X-Filename": "partial.mp4",
            }
            c0_code, _, _ = http_req(
                f"{base_url}/api/tasks/{sec_tid}/artifact-chunk",
                method="POST",
                headers=c_hdr,
                data=b"PARTIAL_CHUNK_0",
            )
            assert c0_code == 200
            orphan_dir = outputs_dir / sec_tid / ".chunks_orphan_up_01"
            assert orphan_dir.is_dir(), "Expected disk-backed .chunks directory during partial upload"

            mismatch_hdr = {**c_hdr, "X-Chunk-Index": "1", "X-Total-Chunks": "5"}
            cm_code, _, _ = http_req(
                f"{base_url}/api/tasks/{sec_tid}/artifact-chunk",
                method="POST",
                headers=mismatch_hdr,
                data=b"PARTIAL_CHUNK_1",
            )
            assert cm_code == 400, f"Expected 400 on mismatched total_chunks, got {cm_code}"

            http_req(f"{base_url}/api/tasks/{sec_tid}/cancel", method="POST", headers={"X-Bridge-Token": token})
            assert not orphan_dir.exists(), "Orphan .chunks directory was not cleaned up on cancel_task"
            assert f"{sec_tid}:orphan_up_01" not in state.chunk_uploads

            # 7c. Stale claimed task auto-reaper
            stale_task = state.create_task({"action": "diagnose", "timeout_sec": 15})
            claimed = state.poll_next_task(0.1, {"tab_id": "99"})
            assert claimed and claimed["id"] == stale_task["id"]
            with state.lock:
                state._task_mono[stale_task["id"]] = time.monotonic() - 500.0
            reaped = state.get_task(stale_task["id"])
            assert reaped and reaped["status"] == "failed" and reaped["error_code"] == "STALE_TASK_TIMEOUT"

            # 7d. Bounded in-memory task eviction + transparent lazy disk reload
            first_evict_id = result["id"]
            for i in range(bridge_server.MAX_IN_MEMORY_TASKS + 5):
                t_extra = state.create_task({"action": "diagnose", "timeout_sec": 15})
                state.complete_task(t_extra["id"], {"ok": True, "response_text": f"done {i}"})
            assert len(state.tasks) <= bridge_server.MAX_IN_MEMORY_TASKS, f"Memory cache exceeded cap: {len(state.tasks)}"
            assert first_evict_id not in state.tasks, "Oldest completed task should have been evicted from RAM"
            reloaded_code, _, reloaded_body = http_req(
                f"{base_url}/api/tasks/{first_evict_id}",
                headers={"X-Bridge-Token": token},
            )
            assert reloaded_code == 200, f"Evicted task failed lazy disk reload: {reloaded_code}"
            assert json.loads(reloaded_body.decode("utf-8"))["task"]["id"] == first_evict_id

            print("ALL E2E TESTS PASSED!")
            print(f"Verified task_id={result['id']}, artifacts={len(result['artifacts'])}, code_files={len(result['code_files'])}")
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Gemini Web Local Bridge CLI
Used by the user or an AI agent to check status, submit image/video/CG tasks
to the local Edge browser's logged-in Gemini tab, wait for completion, and
print structured JSON with absolute output file paths on disk.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
TOKEN_FILE = ROOT_DIR / "bridge_token.txt"
DEFAULT_URL = "http://127.0.0.1:18923"


def load_token(explicit: str | None) -> str:
    if explicit:
        return explicit.strip()
    if TOKEN_FILE.exists():
        return TOKEN_FILE.read_text(encoding="utf-8").strip()
    raise SystemExit(
        f"Bridge token file not found at {TOKEN_FILE}. Start the bridge server first (start_bridge.ps1)."
    )


def api_request(
    base_url: str,
    token: str,
    method: str,
    path: str,
    payload: dict[str, Any] | None = None,
    timeout: int = 30,
) -> dict[str, Any]:
    url = base_url.rstrip("/") + path
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "X-Bridge-Token": token,
        "Accept": "application/json",
    }
    if data is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            err_json = json.loads(body)
        except Exception:
            err_json = {"ok": False, "error": body or str(exc)}
        raise SystemExit(f"HTTP {exc.code}: {json.dumps(err_json, ensure_ascii=False)}")
    except urllib.error.URLError as exc:
        raise SystemExit(
            f"Cannot connect to local bridge at {base_url} ({exc.reason}). "
            "Run start_bridge.ps1 first."
        )


def wait_for_task(base_url: str, token: str, task_id: str, timeout_sec: int, quiet: bool = False) -> dict[str, Any]:
    start = time.monotonic()
    last_progress = ""
    while True:
        res = api_request(base_url, token, "GET", f"/api/tasks/{task_id}")
        task = res["task"]
        status = task["status"]
        progress = task.get("progress") or status
        if not quiet and progress != last_progress:
            elapsed = int(time.monotonic() - start)
            sys.stderr.write(f"[{elapsed:>3d}s] [{status}] {progress}\n")
            sys.stderr.flush()
            last_progress = progress

        if status in ("completed", "failed", "cancelled"):
            return task

        if time.monotonic() - start > timeout_sec + 30:
            api_request(base_url, token, "POST", f"/api/tasks/{task_id}/cancel")
            raise SystemExit(f"Timed out waiting for task {task_id} after {timeout_sec}s.")
        time.sleep(1.5)


def cmd_status(args: argparse.Namespace) -> None:
    token = load_token(args.token)
    res = api_request(args.url, token, "GET", "/api/status")
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_list(args: argparse.Namespace) -> None:
    token = load_token(args.token)
    res = api_request(args.url, token, "GET", f"/api/tasks?limit={args.limit}")
    print(json.dumps(res, ensure_ascii=False, indent=2))


def cmd_get(args: argparse.Namespace) -> None:
    token = load_token(args.token)
    res = api_request(args.url, token, "GET", f"/api/tasks/{args.task_id}")
    print(json.dumps(res["task"], ensure_ascii=False, indent=2))


def cmd_diagnose(args: argparse.Namespace) -> None:
    token = load_token(args.token)
    payload: dict[str, Any] = {"action": "diagnose", "timeout_sec": 30}
    if args.open_menu:
        payload["tool_label"] = "open_menu"
    created = api_request(
        args.url,
        token,
        "POST",
        "/api/tasks",
        payload,
    )
    tid = created["task"]["id"]
    task = wait_for_task(args.url, token, tid, timeout_sec=30, quiet=args.quiet)
    print(json.dumps(task, ensure_ascii=False, indent=2))
    if task["status"] != "completed":
        raise SystemExit(1)


def cmd_capture(args: argparse.Namespace) -> None:
    token = load_token(args.token)
    payload: dict[str, Any] = {
        "action": "diagnose",
        "tool_label": "capture_current",
        "download_strategy": args.download_strategy,
        "timeout_sec": 90,
    }
    created = api_request(args.url, token, "POST", "/api/tasks", payload)
    tid = created["task"]["id"]
    task = wait_for_task(args.url, token, tid, timeout_sec=90, quiet=args.quiet)
    print(json.dumps(task, ensure_ascii=False, indent=2))
    if task["status"] != "completed":
        raise SystemExit(1)


def cmd_submit(args: argparse.Namespace) -> None:
    token = load_token(args.token)
    prompt = args.prompt
    if args.prompt_file:
        prompt = Path(args.prompt_file).read_text(encoding="utf-8").strip()
    if not prompt:
        raise SystemExit("Either --prompt or --prompt-file is required.")

    attachments = [str(Path(p).expanduser().resolve()) for p in (args.attach or [])]
    timeout_sec = args.timeout if args.timeout is not None else (360 if args.mode == "video" else 180)

    payload: dict[str, Any] = {
        "action": "generate",
        "prompt": prompt,
        "mode": args.mode,
        "new_chat": not args.continue_chat,
        "extract_code": not args.no_extract_code,
        "download_strategy": args.download_strategy,
        "timeout_sec": timeout_sec,
        "attachments": attachments,
    }
    if args.tool_label:
        payload["tool_label"] = args.tool_label

    # Warn early if Edge worker isn't currently connected
    if not args.quiet:
        status = api_request(args.url, token, "GET", "/api/status")
        if not status.get("worker", {}).get("online"):
            sys.stderr.write(
                "[warn] Edge Gemini worker is currently offline. "
                "Make sure Edge is open on https://gemini.google.com with the bridge extension loaded.\n"
            )
            sys.stderr.flush()

    created = api_request(args.url, token, "POST", "/api/tasks", payload)
    task = created["task"]

    if not args.wait:
        print(json.dumps(task, ensure_ascii=False, indent=2))
        return

    final_task = wait_for_task(args.url, token, task["id"], timeout_sec=timeout_sec, quiet=args.quiet)
    print(json.dumps(final_task, ensure_ascii=False, indent=2))
    if final_task["status"] != "completed":
        raise SystemExit(1)


def main() -> None:
    parser = argparse.ArgumentParser(description="Gemini Web Local Bridge CLI")
    parser.add_argument("--url", default=DEFAULT_URL, help=f"Bridge base URL (default: {DEFAULT_URL})")
    parser.add_argument("--token", default=None, help="Bridge token (defaults to bridge_token.txt)")
    sub = parser.add_subparsers(dest="command", required=True)

    p_status = sub.add_parser("status", help="Check bridge & Edge worker connection status")
    p_status.set_defaults(func=cmd_status)

    p_list = sub.add_parser("list", help="List recent tasks")
    p_list.add_argument("--limit", type=int, default=10)
    p_list.set_defaults(func=cmd_list)

    p_get = sub.add_parser("get", help="Get task details by ID")
    p_get.add_argument("task_id")
    p_get.set_defaults(func=cmd_get)

    p_diag = sub.add_parser("diagnose", help="Inspect live Gemini Web DOM selectors in Edge")
    p_diag.add_argument("--open-menu", action="store_true", help="Temporarily open the + tools menu and list its exact items")
    p_diag.add_argument("--quiet", action="store_true")
    p_diag.set_defaults(func=cmd_diagnose)

    p_cap = sub.add_parser("capture", help="Capture media/text from the latest response already visible in Edge")
    p_cap.add_argument(
        "--download-strategy",
        choices=["auto", "direct", "native"],
        default="auto",
        help="Media capture mode (default: auto)",
    )
    p_cap.add_argument("--quiet", action="store_true")
    p_cap.set_defaults(func=cmd_capture)

    p_submit = sub.add_parser("submit", help="Submit an image / CG video / Canvas / text generation task")
    p_submit.add_argument("--prompt", "-p", default="", help="Prompt text to send to Gemini Web")
    p_submit.add_argument("--prompt-file", default=None, help="Read prompt text from a UTF-8 file")
    p_submit.add_argument(
        "--mode",
        "-m",
        choices=["auto", "image", "video", "canvas", "chat"],
        default="auto",
        help="Generation mode / tool hint (default: auto)",
    )
    p_submit.add_argument("--tool-label", default=None, help="Optional exact UI label of a Gemini tool chip to click")
    p_submit.add_argument(
        "--attach",
        "-a",
        action="append",
        default=[],
        help="Local reference image/file path to attach (repeatable)",
    )
    p_submit.add_argument(
        "--continue-chat",
        action="store_true",
        help="Send in current Gemini conversation instead of starting a new chat",
    )
    p_submit.add_argument(
        "--download-strategy",
        choices=["auto", "direct", "native"],
        default="auto",
        help="Media capture mode: auto (fetch then native download fallback), direct, or native",
    )
    p_submit.add_argument("--no-extract-code", action="store_true", help="Do not extract fenced code blocks to files")
    p_submit.add_argument("--timeout", type=int, default=None, help="Generation timeout in seconds")
    p_submit.add_argument("--wait", "-w", action="store_true", help="Wait until task finishes and print result JSON")
    p_submit.add_argument("--quiet", "-q", action="store_true", help="Suppress stderr progress updates")
    p_submit.set_defaults(func=cmd_submit)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()

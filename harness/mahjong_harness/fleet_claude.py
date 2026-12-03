"""Restricted Claude Code subprocess for one Mahjong decision.

The CLI's USD limit is a post-call estimate. The loopback relay independently
admits one capped request to a pinned provider/model. The CLI receives only a
random, single-use local credential, never the Anthropic credential.
"""

import hmac
import http.client
import json
import math
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

MODEL = "claude-haiku-4-5-20251001"
MAX_OUTPUT = 1024
# The full 200k input window at the conservative 1-hour cache-write rate
# ($2/M), plus capped output at $5/M. Includes cold starts and CLI overhead.
MIN_RESERVATION = (200_000 * 2 + MAX_OUTPUT * 5) / 1_000_000
FLAGS = (
    "--print",
    "--bare",
    "--output-format",
    "json",
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--permission-mode",
    "dontAsk",
    "--setting-sources",
    "",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--max-turns",
    "1",
)


class WorkerError(ValueError):
    """Only operator-safe messages may be returned over the worker protocol."""


def remaining(deadline):
    seconds = deadline / 1000 - time.time()
    if not math.isfinite(seconds) or seconds <= 0:
        raise WorkerError("Decision deadline elapsed")
    return seconds


def environment(directory):
    variables = {
        k: os.environ[k]
        for k in ("PATH", "SYSTEMROOT", "WINDIR", "COMSPEC")
        if k in os.environ
    }
    variables.update(
        {
            "HOME": directory,
            "USERPROFILE": directory,
            "APPDATA": directory,
            "LOCALAPPDATA": directory,
            "TMP": directory,
            "TEMP": directory,
            "TMPDIR": directory,
            "CLAUDE_CONFIG_DIR": directory,
            "DISABLE_AUTOUPDATER": "1",
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
            "DISABLE_PROMPT_CACHING": "1",
            "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING": "1",
            "CLAUDE_CODE_MAX_OUTPUT_TOKENS": str(MAX_OUTPUT),
        }
    )
    return variables


def preflight():
    pin = os.environ.get("FLEET_CLAUDE_VERSION", "")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", pin):
        raise WorkerError("Set FLEET_CLAUDE_VERSION to the exact Claude Code version")
    if os.environ.get("FLEET_CLAUDE_MODEL", MODEL) != MODEL:
        raise WorkerError("Claude model differs from the verified pricing profile")
    binary = shutil.which(os.environ.get("FLEET_CLAUDE_BIN", "claude"))
    if not binary or (os.name == "nt" and Path(binary).suffix.lower() != ".exe"):
        raise WorkerError("Install the native Claude Code executable")
    if not os.environ.get("ANTHROPIC_API_KEY", "").strip():
        raise WorkerError("Set ANTHROPIC_API_KEY for the Claude worker")
    with tempfile.TemporaryDirectory(prefix="mahjong-check-") as directory:

        def inspect(flag):
            result = subprocess.run(
                [binary, flag],
                cwd=directory,
                env=environment(directory),
                capture_output=True,
                timeout=8,
                check=True,
                text=True,
                stdin=subprocess.DEVNULL,
                encoding="utf-8",
            )
            return result.stdout

        actual = inspect("--version").split()
        if not actual or actual[0] != pin:
            raise WorkerError("Claude Code version does not match FLEET_CLAUDE_VERSION")
        help_text = inspect("--help")
        if any(
            flag not in help_text
            for flag in (*FLAGS, "--max-budget-usd")
            if flag.startswith("--")
        ):
            raise WorkerError(
                "Pinned Claude Code lacks required isolation or budget flags"
            )
    return binary, pin


class Relay(BaseHTTPRequestHandler):
    """Forward a single authenticated, tool-free text request to Anthropic."""

    def setup(self):
        self.request.settimeout(max(0.01, self.server.deadline / 1000 - time.time()))
        super().setup()

    def log_message(self, *args):
        pass  # HTTP paths or provider errors do not belong in game evidence.

    def do_POST(self):  # noqa: N802 (HTTP handler convention)
        server = self.server
        if (
            self.path.partition("?")[0] != "/v1/messages"
            or server.used
            or not hmac.compare_digest(self.headers.get("x-api-key", ""), server.nonce)
        ):
            self.send_error(403)
            return
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 2_000_000:
                raise WorkerError("Invalid request size")
            raw = json.loads(self.rfile.read(size))
            if raw["model"] != MODEL or raw.get("tools") or raw.get("tool_choice"):
                raise WorkerError("Unsupported model or tools")

            # Only plain text is admitted, including CLAUDE's system blocks.
            # Server-side tools, linked files and extra fee-bearing API features
            # cannot be smuggled into this request.
            def plain(content):
                if isinstance(content, str):
                    return content
                if not isinstance(content, list) or any(
                    b["type"] != "text" or not isinstance(b["text"], str)
                    for b in content
                ):
                    raise WorkerError("Unsupported content")
                return [{"type": "text", "text": block["text"]} for block in content]

            messages = []
            for msg in raw["messages"]:
                if msg["role"] not in ("user", "assistant"):
                    raise WorkerError("Unsupported role")
                messages.append({"role": msg["role"], "content": plain(msg["content"])})
            body = dict(
                model=MODEL,
                system=plain(raw.get("system", "")),
                messages=messages,
                max_tokens=MAX_OUTPUT,
                stream=raw.get("stream") is True,
            )
            seconds = remaining(server.deadline)
        except (KeyError, ValueError, TypeError):
            self.send_error(400)
            return
        # HTTPServer serves one connection at a time. Even an upstream timeout
        # or a retry by the CLI cannot trigger a second billable request.
        server.used = True
        server.meter["usage"] = None
        upstream = http.client.HTTPSConnection("api.anthropic.com", timeout=seconds)
        try:
            upstream.request(
                "POST",
                "/v1/messages",
                json.dumps(body).encode(),
                {
                    "content-type": "application/json",
                    "anthropic-version": "2023-06-01",
                    "x-api-key": server.secret,
                },
            )
            result = upstream.getresponse()
            payload = result.read(4_000_001)
            if len(payload) > 4_000_000:
                raise OSError("response limit")
            self.send_response(result.status)
            self.send_header(
                "content-type", result.getheader("content-type", "application/json")
            )
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (OSError, http.client.HTTPException):
            self.send_error(502)
        finally:
            upstream.close()


def run(binary, prompt, system, budget, deadline, meter):
    if budget < MIN_RESERVATION:
        raise WorkerError(
            f"Claude requires a per-attempt reservation of ${MIN_RESERVATION:.5f}"
        )
    remaining(deadline)
    with (
        tempfile.TemporaryDirectory(prefix="mahjong-claude-") as directory,
        HTTPServer(("127.0.0.1", 0), Relay) as server,
    ):
        server.deadline = deadline
        server.meter = meter
        server.used = False
        server.secret = os.environ["ANTHROPIC_API_KEY"]
        server.nonce = secrets.token_hex(24)
        env = environment(directory)
        env.update(
            ANTHROPIC_API_KEY=server.nonce,
            ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}",
        )
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )
        thread.start()
        try:
            command = [
                binary,
                *FLAGS,
                "--model",
                MODEL,
                "--max-budget-usd",
                str(budget),
                "--system-prompt",
                system,
            ]
            result = subprocess.run(
                command,
                cwd=directory,
                env=env,
                input=prompt,
                capture_output=True,
                encoding="utf-8",
                timeout=remaining(deadline),
            )
            if result.returncode or not server.used:
                raise WorkerError("Claude Code did not complete a provider decision")
            envelope = json.loads(result.stdout)
            if envelope.get("is_error") or envelope.get("subtype") != "success":
                raise WorkerError("Claude Code returned an unsuccessful decision")
            usage = envelope["usage"]
            inputs = sum(
                usage.get(field, 0)
                for field in (
                    "input_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                )
            )
            cost = envelope["total_cost_usd"]
            if (
                type(cost) not in (int, float)
                or not 0 < cost <= budget
                or type(inputs) is not int
                or inputs <= 0
                or type(usage["output_tokens"]) is not int
                or not 0 < usage["output_tokens"] <= MAX_OUTPUT
            ):
                raise WorkerError("Claude Code returned invalid usage")
            meter["usage"] = dict(
                inputTokens=inputs, outputTokens=usage["output_tokens"], costUsd=cost
            )
            return json.loads(envelope["result"]), meter["usage"]
        finally:
            server.shutdown()
            thread.join()

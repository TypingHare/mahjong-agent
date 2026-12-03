"""Exercise all three adapters without sending a provider request."""

import http.client
import json
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest

from mahjong_harness import fleet_claude, fleet_worker
from mahjong_harness.agents import DeciderError
from mahjong_harness.fleet_protocol import choices, public_view, verify
from mahjong_harness.state import SnapshotError
from tests.test_agents import answer, threat_turn


def request():
    view = public_view(0, threat_turn())
    return dict(
        attemptId="attempt-1",
        seat=0,
        view=view,
        history=[],
        evidence=[],
        legalMoves=choices(0, view),
        budgetUsd=1,
        deadlineAt=int(time.time() * 1000) + 15000,
    )


def test_local_jsonl_after_bad_request():
    req = request()
    result = subprocess.run(
        [sys.executable, "-m", "mahjong_harness.fleet_worker", "local"],
        cwd=fleet_worker.HARNESS,
        input="{}\n" + json.dumps(req) + "\n",
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    failure, success = map(json.loads, result.stdout.splitlines())
    assert failure["usage"] == fleet_worker.ZERO
    assert verify(success, req)["ranking"] == req["legalMoves"]
    assert success["usage"] == fleet_worker.ZERO


@pytest.mark.parametrize("sharing", [False, True])
def test_team_uses_full_decider_and_actual_sdk_usage(monkeypatch, tmp_path, sharing):
    # Private test config uses a synthetic key; install a local transport.
    secret_file = tmp_path / ".env"
    example = (fleet_worker.HARNESS / ".env.example").read_text(encoding="utf8")
    example = example.replace(
        "OPENAI_API_KEY=\n", "OPENAI_API_KEY=sk-" + "a" * 32 + "\n"
    )
    example = example.replace("MODEL=\n", "MODEL=gpt-5-nano\n")
    secret_file.write_text(example, encoding="utf8")
    monkeypatch.setenv("MAHJONG_HARNESS_ENV", str(secret_file))
    import openai

    calls = []

    class RecordingSDK:
        def __init__(self, **opts):
            assert opts["max_retries"] == 0
            self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))
            self.responses = SimpleNamespace(create=self.create)

        async def create(self, **opts):
            calls.append(opts)
            return SimpleNamespace(
                usage=SimpleNamespace(prompt_tokens=7, completion_tokens=3),
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(content=answer(["a2", "a1", "a0"]))
                    )
                ],
            )

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            pass

    monkeypatch.setattr(openai, "AsyncOpenAI", RecordingSDK)
    monkeypatch.setattr(openai, "DefaultAsyncHttpxClient", lambda **_: None)
    monkeypatch.setenv("FLEET_SHARE_FRIDAY_BUDGET", "1" if sharing else "0")
    budget_lib, _, _, _, profile, _, _ = fleet_worker.team_config()
    shared_path = tmp_path / "friday.sqlite"
    monkeypatch.setattr(budget_lib, "LEDGER", shared_path)
    req = request()
    reply = fleet_worker.decide("team", req)
    assert verify(reply, req)["usage"]["inputTokens"] == 7
    assert reply["usage"]["costUsd"] == (7 * 0.25 + 3 * 2) / 1_000_000
    assert reply["ranking"][0] == fleet_worker.state_for(req)[1].actions[2].message
    assert len(calls) == 1 and calls[0]["max_completion_tokens"] == 2048
    assert shared_path.exists() == sharing
    if sharing:
        with budget_lib.friday_ledger(profile).transaction() as db:
            assert db.execute(
                "SELECT charged,input_tokens,output_tokens FROM requests"
            ).fetchall() == [(7750, 7, 3)]
    req["budgetUsd"] = 0.00001
    meter = {"usage": None}
    with pytest.raises(DeciderError):
        fleet_worker.decide("team", req, meter)
    assert meter["usage"] == fleet_worker.ZERO
    assert len(calls) == 1
    monkeypatch.setenv("FLEET_TEAM_FINGERPRINT", "different-configuration")
    with pytest.raises(fleet_claude.WorkerError, match="fingerprint"):
        fleet_worker.preflight("team")
    assert len(calls) == 1


def test_claude_one_billable_request_with_private_cli_and_verified_usage(monkeypatch):
    req = request()
    monkeypatch.setattr(fleet_claude, "preflight", lambda: ("fake-claude", "2.1.999"))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "private-provider-test-value")
    monkeypatch.setenv("MAHJONG_AGENT_PASSWORD", "never-forward")
    billed = []

    class Upstream:
        def __init__(self, host, timeout):
            assert host == "api.anthropic.com" and timeout > 0

        def request(self, method, path, body, headers):
            assert headers["x-api-key"] == "private-provider-test-value"
            billed.append(json.loads(body))

        def getresponse(self):
            return SimpleNamespace(
                status=200,
                read=lambda _: b"{}",
                getheader=lambda *_: "application/json",
            )

        def close(self):
            pass

    monkeypatch.setattr(http.client, "HTTPSConnection", Upstream)

    def cli(command, **kwargs):
        env = kwargs["env"]
        assert command[command.index("--tools") + 1] == ""
        assert "--bare" in command and "--strict-mcp-config" in command
        assert "MAHJONG_AGENT_PASSWORD" not in env
        assert env["ANTHROPIC_API_KEY"] != "private-provider-test-value"
        assert kwargs["cwd"] == env["CLAUDE_CONFIG_DIR"]
        address = env["ANTHROPIC_BASE_URL"].removeprefix("http://")

        def post(body):
            connection = http.client.HTTPConnection(address, timeout=2)
            try:
                connection.request(
                    "POST",
                    "/v1/messages",
                    json.dumps(body).encode(),
                    {"x-api-key": env["ANTHROPIC_API_KEY"]},
                )
                return connection.getresponse().status
            finally:
                connection.close()

        body = {
            "model": fleet_claude.MODEL,
            "messages": [{"role": "user", "content": "mahjong"}],
            "max_tokens": 8000,
            "speed": "fast",
        }
        assert post(dict(body, tools=[{"type": "web_search"}])) == 400
        assert post(body) == 200
        assert post(body) == 403
        result = {
            "subtype": "success",
            "is_error": False,
            "total_cost_usd": 0.0001,
            "usage": {"input_tokens": 4, "output_tokens": 4},
            "result": json.dumps(
                {
                    "ranking": ["a0", "a1", "a2"],
                    "evidence": [],
                    "reason": "Based on current hand.",
                }
            ),
        }
        return SimpleNamespace(returncode=0, stdout=json.dumps(result))

    monkeypatch.setattr(subprocess, "run", cli)
    reply = fleet_worker.decide("claude", req)
    assert verify(reply, req)["usage"]["costUsd"] == 0.0001
    assert len(billed) == 1
    assert (
        "speed" not in billed[0] and billed[0]["max_tokens"] == fleet_claude.MAX_OUTPUT
    )
    req["budgetUsd"] = 0.01
    with pytest.raises(fleet_claude.WorkerError, match="reservation"):
        fleet_worker.decide("claude", req)
    assert len(billed) == 1


def test_hidden_hand_and_expired_deadline_are_rejected():
    req = request()
    req["view"]["players"][1]["hand"] = [0]
    with pytest.raises(SnapshotError, match="Concealed|hidden"):
        fleet_worker.decide("local", req)
    with pytest.raises(fleet_claude.WorkerError, match="deadline"):
        fleet_worker.decide("local", dict(req, deadlineAt=0))


def test_claude_rejects_version_mismatch_without_provider(monkeypatch):
    monkeypatch.setenv("FLEET_CLAUDE_VERSION", "2.1.50")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "local-test")
    monkeypatch.setattr(fleet_claude.shutil, "which", lambda _: "/bin/claude.exe")
    calls = []

    def version(argv, **kwargs):
        calls.append(argv)
        assert "ANTHROPIC_API_KEY" not in kwargs["env"]
        return SimpleNamespace(stdout="2.1.51 (Claude Code)")

    monkeypatch.setattr(subprocess, "run", version)
    with pytest.raises(fleet_claude.WorkerError, match="does not match"):
        fleet_claude.preflight()
    assert len(calls) == 1

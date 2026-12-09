"""Verify that offline results come from a model call for every input."""

from unittest.mock import Mock

import pytest
from catalog import GAME_REQUESTS
from offline_reply import evaluate


@pytest.mark.parametrize("text", ["Hello", *GAME_REQUESTS, "牌" * 50])
def test_every_message_reaches_the_model(text):
    model = Mock(return_value=("local-test", "the raw response"))
    result = evaluate(text, "local-test", True, model)
    model.assert_called_once_with("local-test", result["messages"])
    system, user = result["messages"]
    assert text not in system["content"]
    assert "你的手牌" in system["content"]
    assert text in user["content"]
    assert result["raw_reply"] == "the raw response"


def test_failed_call_has_no_answer():
    model = Mock(side_effect=ConnectionRefusedError("service unavailable"))
    result = evaluate("hello", "local-test", False, model)
    assert result["status"] == "untested"
    assert "你的手牌" not in result["messages"][0]["content"]
    assert "raw_reply" not in result


def test_catalog_size_and_server_length():
    assert len(GAME_REQUESTS) == len(set(GAME_REQUESTS)) == 50
    assert all(0 < len(message) <= 40 for message in GAME_REQUESTS)

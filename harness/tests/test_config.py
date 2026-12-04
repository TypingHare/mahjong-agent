"""Tests for reading and checking the configuration."""

from pathlib import Path

import pytest
from dotenv import dotenv_values

from mahjong_harness.config import (
    OPTIONAL_VARIABLES,
    REQUIRED_VARIABLES,
    Config,
    ConfigError,
    load_config,
)

WORKSPACE_ROOT = Path(__file__).resolve().parent.parent

# A made-up key. It only has to be recognizable in the "never printed" tests.
FAKE_KEY = "sk-test-not-a-real-key"


def valid_env() -> dict[str, str]:
    """Return a complete, valid set of variables. Each test changes one part."""
    return {
        "OPENAI_API_KEY": FAKE_KEY,
        "MODEL": "test-model",
        "REASONING_EFFORT": "low",
        "INPUT_PRICE_USD_PER_MTOK": "0.25",
        "OUTPUT_PRICE_USD_PER_MTOK": "2",
        "LEAD_MODEL": "test-lead-model",
        "LEAD_REASONING_EFFORT": "",
        "LEAD_CALL_TIMEOUT_MS": "5000",
        "LEAD_INPUT_PRICE_USD_PER_MTOK": "0.75",
        "LEAD_OUTPUT_PRICE_USD_PER_MTOK": "4.5",
        "CALL_TIMEOUT_MS": "3000",
        "DECISION_BUDGET_MS": "10000",
        "GAME_BUDGET_USD": "1",
        "BATCH_BUDGET_USD": "20",
        "BACKUP_POLICY": "1",
        "ENVIRONMENT": "1",
        "OBSERVER": "0",
        "LEAD_TOOL": "1",
    }


def test_valid_values_are_read():
    config = load_config(valid_env())

    assert config == Config(
        openai_api_key=FAKE_KEY,
        model="test-model",
        reasoning_effort="low",
        input_price=0.25,
        output_price=2.0,
        lead_model="test-lead-model",
        lead_reasoning_effort="",
        lead_call_timeout_ms=5000,
        lead_input_price=0.75,
        lead_output_price=4.5,
        call_timeout_ms=3000,
        decision_budget_ms=10000,
        game_budget_usd=1.0,
        batch_budget_usd=20.0,
        backup_policy=True,
        environment=True,
        observer=False,
        lead_tool=True,
    )


def test_env_example_lists_exactly_the_known_variables():
    example = dotenv_values(WORKSPACE_ROOT / ".env.example")

    assert set(example) == set(REQUIRED_VARIABLES) | set(OPTIONAL_VARIABLES)


def test_env_example_is_valid_once_key_and_model_are_filled_in():
    example = dict(dotenv_values(WORKSPACE_ROOT / ".env.example"))
    # The example leaves these two empty on purpose.
    assert example["OPENAI_API_KEY"] == ""
    assert example["MODEL"] == ""
    assert example["LEAD_MODEL"] == ""
    example["OPENAI_API_KEY"] = FAKE_KEY
    example["MODEL"] = "test-model"
    example["LEAD_MODEL"] = "test-lead-model"

    load_config(example)


@pytest.mark.parametrize("key", REQUIRED_VARIABLES)
def test_missing_variable_is_an_error(key):
    env = valid_env()
    del env[key]

    with pytest.raises(ConfigError, match=key):
        load_config(env)


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("OPENAI_API_KEY", "   "),
        ("MODEL", ""),
        ("REASONING_EFFORT", "extreme"),
        ("INPUT_PRICE_USD_PER_MTOK", "0"),
        ("OUTPUT_PRICE_USD_PER_MTOK", "free"),
        ("CALL_TIMEOUT_MS", "0"),
        ("CALL_TIMEOUT_MS", "-5"),
        ("CALL_TIMEOUT_MS", "3.5"),
        ("DECISION_BUDGET_MS", "ten"),
        ("GAME_BUDGET_USD", "0"),
        ("GAME_BUDGET_USD", "nan"),
        ("BATCH_BUDGET_USD", "inf"),
        ("BATCH_BUDGET_USD", "-1"),
        ("BACKUP_POLICY", "2"),
        ("ENVIRONMENT", "true"),
        ("OBSERVER", ""),
        ("LEAD_TOOL", "yes"),
    ],
)
def test_invalid_value_is_an_error(key, value):
    env = valid_env()
    env[key] = value

    with pytest.raises(ConfigError, match=key):
        load_config(env)


def test_call_timeout_above_decision_budget_is_an_error():
    env = valid_env()
    env["CALL_TIMEOUT_MS"] = "12000"

    with pytest.raises(ConfigError, match="must not be above DECISION_BUDGET_MS"):
        load_config(env)


def test_every_problem_is_reported_at_once():
    env = valid_env()
    env["MODEL"] = ""
    env["BACKUP_POLICY"] = "yes"
    del env["GAME_BUDGET_USD"]

    with pytest.raises(ConfigError) as caught:
        load_config(env)

    message = str(caught.value)
    assert "MODEL" in message
    assert "BACKUP_POLICY" in message
    assert "GAME_BUDGET_USD" in message


def test_api_key_is_never_shown():
    assert FAKE_KEY not in repr(load_config(valid_env()))

    env = valid_env()
    env["OBSERVER"] = "2"
    with pytest.raises(ConfigError) as caught:
        load_config(env)
    assert FAKE_KEY not in str(caught.value)


def test_reasoning_effort_may_be_empty_but_must_be_present():
    env = valid_env()
    env["REASONING_EFFORT"] = ""

    assert load_config(env).reasoning_effort == ""

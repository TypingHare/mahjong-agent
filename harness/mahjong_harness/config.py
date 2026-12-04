"""Read and check the harness configuration.

Every setting comes from an environment variable. In normal use the variables
are in the `.env` file in the workspace root (see `.env.example`).

The rule from the team repository: check each value at start and stop with an
error if one is not valid. So there are no hidden defaults here. A missing
variable is an error, and `.env.example` holds the starting values.

The settings are listed in `docs/architecture.zh.md`, section 7.1.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field

from dotenv import find_dotenv, load_dotenv

# Every variable the harness reads. A test compares this list with
# `.env.example`, so the two cannot drift apart.
REQUIRED_VARIABLES = (
    "OPENAI_API_KEY",
    "MODEL",
    "REASONING_EFFORT",
    "INPUT_PRICE_USD_PER_MTOK",
    "OUTPUT_PRICE_USD_PER_MTOK",
    "LEAD_MODEL",
    "LEAD_REASONING_EFFORT",
    "LEAD_CALL_TIMEOUT_MS",
    "LEAD_INPUT_PRICE_USD_PER_MTOK",
    "LEAD_OUTPUT_PRICE_USD_PER_MTOK",
    "CALL_TIMEOUT_MS",
    "DECISION_BUDGET_MS",
    "GAME_BUDGET_USD",
    "BATCH_BUDGET_USD",
    "BACKUP_POLICY",
    "ENVIRONMENT",
    "OBSERVER",
    "LEAD_TOOL",
)
# Variables that may be left out. Each has a default (see `load_config`).
OPTIONAL_VARIABLES = (
    "STRENGTH",
    "STRENGTH_OWN_ERROR",
    "CHAT",
    "CHAT_HAND_BUDGET_USD",
)


class ConfigError(ValueError):
    """The configuration is missing a variable or holds a value that is not valid."""


@dataclass(frozen=True)
class Config:
    """The checked settings of one harness process."""

    # The API key is left out of `repr()` so it cannot reach a log by accident.
    openai_api_key: str = field(repr=False)
    # Model name for every LLM call.
    model: str
    # How hard a reasoning model thinks; "" means the setting is not sent.
    reasoning_effort: str
    # Prices of the model in US dollars for one million tokens. The budget
    # limits are computed from them.
    input_price: float
    output_price: float
    # The stronger model. It answers for the lead agent and for the decision
    # to win or wait, which are few calls but the ones that matter most.
    lead_model: str
    lead_reasoning_effort: str
    lead_call_timeout_ms: int
    lead_input_price: float
    lead_output_price: float
    # Longest wait for one LLM call, in milliseconds.
    call_timeout_ms: int
    # Target time for one whole decision, in milliseconds.
    decision_budget_ms: int
    # Spending limit for LLM calls in one game, in US dollars.
    game_budget_usd: float
    # Spending limit for LLM calls in one batch of test games, in US dollars.
    batch_budget_usd: float
    # True: play a backup move when the LLM fails. False: send nothing.
    backup_policy: bool
    # True: prompts include the environment segment.
    environment: bool
    # True: the observer agent writes opponent notes.
    observer: bool
    # True: the lead agent may call the tool `win_chance` (decision D-30).
    lead_tool: bool
    # The strength tier: "top", "senior" or "novice" (decision D-37).
    strength: str = "top"
    # The share of bad decisions the agent already makes by itself, measured
    # against the baseline bot L1. The switch plays that many fewer.
    strength_own_error: float = 0.0
    # What the seat says at the table (decision D-41): "off" nothing, "fixed"
    # fixed sentences, "llm" lines written by the model.
    chat: str = "fixed"
    # Spending limit for chat in one hand, in US dollars.
    chat_hand_budget_usd: float = 0.05


def _read_text(env: Mapping[str, str], key: str, errors: list[str]) -> str:
    """Return a non-empty text value, or record an error and return ""."""
    value = env.get(key, "").strip()
    if not value:
        errors.append(f"{key} is missing or empty")
    return value


def _read_positive_int(env: Mapping[str, str], key: str, errors: list[str]) -> int:
    """Return a whole number above zero, or record an error and return 0."""
    raw = env.get(key, "").strip()
    if not raw:
        errors.append(f"{key} is missing or empty")
        return 0
    try:
        value = int(raw)
    except ValueError:
        errors.append(f"{key} must be a whole number, got {raw!r}")
        return 0
    if value <= 0:
        errors.append(f"{key} must be above 0, got {value}")
        return 0
    return value


def _read_positive_number(env: Mapping[str, str], key: str, errors: list[str]) -> float:
    """Return a number above zero, or record an error and return 0.0."""
    raw = env.get(key, "").strip()
    if not raw:
        errors.append(f"{key} is missing or empty")
        return 0.0
    try:
        value = float(raw)
    except ValueError:
        errors.append(f"{key} must be a number, got {raw!r}")
        return 0.0
    # `value > 0` is False for NaN, and infinity is not a usable limit.
    if not (0 < value < float("inf")):
        errors.append(f"{key} must be above 0, got {raw!r}")
        return 0.0
    return value


# Values the OpenAI API knows for `reasoning_effort`. Which of them a model
# accepts depends on the model. An empty value means: do not send the setting.
REASONING_EFFORTS = ("", "none", "minimal", "low", "medium", "high")
# The strength tiers, strongest first (decision D-37). What each one means is
# in `mahjong_harness/strength.py`.
STRENGTH_TIERS = ("top", "senior", "novice")
# How the seat talks at the table (decision D-41). The first one is the
# default: fixed sentences cost nothing.
CHAT_MODES = ("fixed", "llm", "off")
# The default limit for chat in one hand, in US dollars (the owner's number).
CHAT_HAND_BUDGET_USD = 0.05


def _read_choice(
    env: Mapping[str, str], key: str, allowed: tuple[str, ...], errors: list[str]
) -> str:
    """Return a value from a fixed list. The variable must exist; it may be empty."""
    if key not in env:
        errors.append(f"{key} is missing")
        return ""
    value = env[key].strip()
    if value not in allowed:
        names = ", ".join(repr(item) for item in allowed)
        errors.append(f"{key} must be one of {names}; got {value!r}")
        return ""
    return value


def _read_tier(env: Mapping[str, str], errors: list[str]) -> str:
    """Return the strength tier. A missing or empty variable means "top"."""
    value = env.get("STRENGTH", "").strip() or STRENGTH_TIERS[0]
    if value not in STRENGTH_TIERS:
        names = ", ".join(repr(item) for item in STRENGTH_TIERS)
        errors.append(f"STRENGTH must be one of {names}; got {value!r}")
        return STRENGTH_TIERS[0]
    return value


def _read_chat_mode(env: Mapping[str, str], errors: list[str]) -> str:
    """Return the chat mode. A missing or empty variable means "fixed"."""
    value = env.get("CHAT", "").strip() or CHAT_MODES[0]
    if value not in CHAT_MODES:
        names = ", ".join(repr(item) for item in CHAT_MODES)
        errors.append(f"CHAT must be one of {names}; got {value!r}")
        return CHAT_MODES[0]
    return value


def _read_chat_budget(env: Mapping[str, str], errors: list[str]) -> float:
    """Return the chat limit of one hand. Missing or empty is the default."""
    if not env.get("CHAT_HAND_BUDGET_USD", "").strip():
        return CHAT_HAND_BUDGET_USD
    return _read_positive_number(env, "CHAT_HAND_BUDGET_USD", errors)


def _read_share(env: Mapping[str, str], key: str, errors: list[str]) -> float:
    """Return a number from 0 up to, not including, 1. Missing or empty is 0."""
    raw = env.get(key, "").strip()
    if not raw:
        return 0.0
    try:
        value = float(raw)
    except ValueError:
        errors.append(f"{key} must be a number, got {raw!r}")
        return 0.0
    # `0 <= value < 1` is False for NaN.
    if not (0.0 <= value < 1.0):
        errors.append(f"{key} must be at least 0 and below 1, got {raw!r}")
        return 0.0
    return value


def _read_flag(env: Mapping[str, str], key: str, errors: list[str]) -> bool:
    """Return True for "1" and False for "0". Anything else is an error."""
    raw = env.get(key, "").strip()
    if raw not in ("0", "1"):
        errors.append(f"{key} must be 0 or 1, got {raw!r}")
        return False
    return raw == "1"


def load_config(env: Mapping[str, str] | None = None) -> Config:
    """Read every setting, check it, and return a `Config`.

    With no argument, this loads the `.env` file (searching upward from the
    current directory) and then reads the process environment. Tests pass their
    own mapping instead, so they never touch the real `.env`.

    Raises `ConfigError` with one line for every problem found. The message
    never contains the API key.
    """
    if env is None:
        load_dotenv(find_dotenv(usecwd=True))
        env = os.environ

    errors: list[str] = []
    config = Config(
        openai_api_key=_read_text(env, "OPENAI_API_KEY", errors),
        model=_read_text(env, "MODEL", errors),
        reasoning_effort=_read_choice(
            env, "REASONING_EFFORT", REASONING_EFFORTS, errors
        ),
        input_price=_read_positive_number(env, "INPUT_PRICE_USD_PER_MTOK", errors),
        output_price=_read_positive_number(env, "OUTPUT_PRICE_USD_PER_MTOK", errors),
        lead_model=_read_text(env, "LEAD_MODEL", errors),
        lead_reasoning_effort=_read_choice(
            env, "LEAD_REASONING_EFFORT", REASONING_EFFORTS, errors
        ),
        lead_call_timeout_ms=_read_positive_int(env, "LEAD_CALL_TIMEOUT_MS", errors),
        lead_input_price=_read_positive_number(
            env, "LEAD_INPUT_PRICE_USD_PER_MTOK", errors
        ),
        lead_output_price=_read_positive_number(
            env, "LEAD_OUTPUT_PRICE_USD_PER_MTOK", errors
        ),
        call_timeout_ms=_read_positive_int(env, "CALL_TIMEOUT_MS", errors),
        decision_budget_ms=_read_positive_int(env, "DECISION_BUDGET_MS", errors),
        game_budget_usd=_read_positive_number(env, "GAME_BUDGET_USD", errors),
        batch_budget_usd=_read_positive_number(env, "BATCH_BUDGET_USD", errors),
        backup_policy=_read_flag(env, "BACKUP_POLICY", errors),
        environment=_read_flag(env, "ENVIRONMENT", errors),
        observer=_read_flag(env, "OBSERVER", errors),
        lead_tool=_read_flag(env, "LEAD_TOOL", errors),
        strength=_read_tier(env, errors),
        strength_own_error=_read_share(env, "STRENGTH_OWN_ERROR", errors),
        chat=_read_chat_mode(env, errors),
        chat_hand_budget_usd=_read_chat_budget(env, errors),
    )

    # A single call must fit inside the time for a whole decision. Compare only
    # when both values were read without an error.
    if 0 < config.decision_budget_ms < config.call_timeout_ms:
        errors.append(
            "CALL_TIMEOUT_MS must not be above DECISION_BUDGET_MS "
            f"({config.call_timeout_ms} > {config.decision_budget_ms})"
        )

    if 0 < config.decision_budget_ms < config.lead_call_timeout_ms:
        errors.append(
            "LEAD_CALL_TIMEOUT_MS must not be above DECISION_BUDGET_MS "
            f"({config.lead_call_timeout_ms} > {config.decision_budget_ms})"
        )

    if errors:
        raise ConfigError("Invalid configuration:\n- " + "\n- ".join(errors))
    return config

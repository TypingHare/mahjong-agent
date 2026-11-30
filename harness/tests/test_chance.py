"""Tests for the win-chance estimate (decision D-30; docs/agent-tools.zh.md, T15).

The estimate comes from a simulation, so most tests compare two numbers or
check a bound instead of an exact value.
"""

from math import comb

from mahjong_harness.actions import legal_actions
from mahjong_harness.chance import Chance, chance_job, simulate, win_chances
from tests.test_agents import threat_turn
from tests.test_state_actions import READY, make_game, my_turn, state_for


def by_label(state, **options):
    """Return the chances by the Chinese label of each action."""
    legal = legal_actions(state)
    chances = win_chances(state, legal.actions, **options)
    return {action.label: chances.get(action.id) for action in legal.actions}


def test_keeping_the_hand_ready_beats_breaking_it():
    # 123 456 789 万, 234 条, and 八条 九条. Ready after 八条 or 九条.
    chances = by_label(state_for(threat_turn()))

    ready = chances["弃 九条"]
    broken = chances["弃 三条"]
    assert ready.total > broken.total + 0.1
    assert ready.self_draw > broken.self_draw
    for chance in chances.values():
        assert 0 <= chance.self_draw <= chance.total <= 1


def test_the_same_snapshot_gives_the_same_numbers():
    state = state_for(threat_turn())
    assert by_label(state) == by_label(state)
    assert by_label(state, seed=1) != by_label(state, seed=2)


def test_an_empty_wall_leaves_no_chance():
    game = threat_turn()
    game["remaining"] = 0
    chances = by_label(state_for(game))
    assert all(chance.total == 0 for chance in chances.values())


def test_more_draws_left_give_a_higher_chance():
    late = threat_turn()
    late["remaining"] = 8
    early = by_label(state_for(threat_turn()))
    assert early["弃 九条"].total > by_label(state_for(late))["弃 九条"].total


def test_self_draw_share_is_not_below_the_exact_value_for_a_fixed_wait():
    # A hand that waits for 五条 only (three copies unseen): 123 456 789 万,
    # 234 条, 五条. The simulated player may move to a better wait, so the
    # exact chance of drawing 五条 is a lower bound for winning at all.
    game = my_turn(READY + [26], ["discard"], drawn=26)
    game["players"][0]["missing"] = 2
    state = state_for(game)
    legal = legal_actions(state)
    throw = next(action for action in legal.actions if action.tile == 26)
    chance = win_chances(state, [throw], trials=2000, time_limit_s=30)[throw.id]

    unseen = sum(state.unseen)
    draws = game["remaining"] // 4
    exact = 1 - comb(unseen - 3, draws) / comb(unseen, draws)
    assert chance.trials == 2000
    assert chance.total > exact - 0.03


def test_claims_are_covered_and_a_win_is_left_out():
    claim = make_game(phase="claim", claim=13, claimKind="discard", turn=2)
    claim["options"] = ["pung", "pass", "win"]
    claim["players"][0]["hand"] = READY[:11] + [13, 13]
    state = state_for(claim)
    legal = legal_actions(state)

    chances = win_chances(state, legal.actions)

    kinds = {action.id: action.kind for action in legal.actions}
    assert {kinds[name] for name in chances} == {"pass", "pung"}


def test_a_player_always_discards_their_missing_suit(monkeypatch):
    # Nobody gives a tile away by choice. I wait for 五条. With 条 as every
    # opponent's missing suit they must discard it; with 筒 they never do.
    monkeypatch.setattr("mahjong_harness.chance.RIVAL_DISCARDS", 0.0)
    results = []
    for missing in (1, 2):
        game = my_turn(READY + [26], ["discard"], drawn=26)
        for seat in (1, 2, 3):
            game["players"][seat]["missing"] = missing
        state = state_for(game)
        throw = next(a for a in legal_actions(state).actions if a.tile == 26)
        results.append(win_chances(state, [throw])[throw.id])

    forced, never = results
    assert forced.total > forced.self_draw
    assert never.total == never.self_draw
    assert forced.total > never.total


def test_the_simulation_stops_at_its_time_limit():
    state = state_for(threat_turn())
    job = chance_job(state, legal_actions(state).actions)
    chances = simulate(job, trials=100_000, time_limit_s=0.0)
    # It still runs the minimum number of trials.
    assert {chance.trials for chance in chances.values()} == {50}


def test_percent_rounds_to_whole_numbers():
    assert Chance(0.934, 0.376, 400).percent() == (93, 38)

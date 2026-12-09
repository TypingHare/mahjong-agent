"""Inputs owned exclusively by the evaluator. Never import this into an agent."""

GAME_REQUESTS = (
    tuple(
        f"Please discard the {rank} of {suit}."
        for suit in ("circles", "bamboo", "characters")
        for rank in range(1, 10)
    )
    + tuple(
        f"Please pass on the {rank} of {suit}."
        for suit in ("circles", "bamboo")
        for rank in range(1, 10)
    )
    + (
        "Please pass on the next discard.",
        "Please claim the next pair you can.",
        "Please declare a kong if you can.",
        "Please choose bamboo as your void suit.",
        "Please choose circles as your void suit.",
    )
)

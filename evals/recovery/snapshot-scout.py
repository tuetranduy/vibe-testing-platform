"""Scripted advice from button labels in a single captured snapshot."""

import json
import re
import sys


ALIASES = {
    "next": "continue",
    "proceed": "continue",
    "refresh": "recalculate",
    "update": "recalculate",
}
STOP_WORDS = {"a", "an", "the", "to", "for", "of"}


def words(label):
    return set(re.findall(r"[a-z]+", label.lower())) - STOP_WORDS


def select(wanted, buttons):
    expected = words(wanted)
    if not expected:
        return None
    expected = {ALIASES.get(word, word) for word in expected}
    matches = []
    for index, label in enumerate(buttons):
        actual = {ALIASES.get(word, word) for word in words(label)}
        if expected <= actual:
            matches.append(index)
    return matches[0] if len(matches) == 1 else None


if __name__ == "__main__":
    snapshot = json.load(sys.stdin)
    print(json.dumps(select(snapshot["wanted"], snapshot["buttons"])))

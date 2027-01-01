"""Counts words in a text."""
import re
import sys
from collections import Counter


def words(text):
    """The words of a text, in lower case and in order."""
    return re.findall(r"[a-z']+", text.lower())


def count(text):
    return len(words(text))


def top_words(text, n):
    """The n most frequent words with their counts, equal ones in alphabetical order."""
    if n < 1:
        return []
    return sorted(Counter(words(text)).items(), key=lambda p: (-p[1], p[0]))[:n]


if __name__ == "__main__":
    print(count(sys.stdin.read()))

"""Counts words in a text."""
import re
import sys


def words(text):
    """The words of a text, in lower case and in order."""
    return re.findall(r"[a-z']+", text.lower())


def count(text):
    return len(words(text))


if __name__ == "__main__":
    print(count(sys.stdin.read()))

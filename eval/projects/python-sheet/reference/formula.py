"""Reads formulas (vocabulary: a reference is a cell in a formula, `$` marks included)."""
import re

REFERENCE = re.compile(r"(?<![A-Za-z0-9$.])(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d*)(?![A-Za-z0-9(])")
_TOKEN = re.compile(r"\s*(#REF!|\d+\.?\d*|\.\d+|\$?[A-Za-z]+\$?[1-9]\d*|[A-Za-z]+|[-+*/(),:])")
FUNCTIONS = {"SUM", "MIN", "MAX", "AVG"}


class SyntaxProblem(Exception):
    pass


def column_number(letters):
    n = 0
    for c in letters.upper():
        n = n * 26 + ord(c) - 64
    return n


def column_name(n):
    name = ""
    while n:
        n, rest = divmod(n - 1, 26)
        name = chr(65 + rest) + name
    return name


def position(cell):
    """(row, column) of a cell's name."""
    m = re.fullmatch(r"\$?([A-Za-z]+)\$?([1-9]\d*)", cell)
    if not m:
        raise SyntaxProblem(cell)
    return int(m[2]), column_number(m[1])


def tokens(text):
    found, at, text = [], 0, text.rstrip()
    while at < len(text):
        m = _TOKEN.match(text, at)
        if not m:
            raise SyntaxProblem(text)
        found.append(m[1])
        at = m.end()
    return found


class _Reader:
    """Turns a formula into nested tuples."""

    def __init__(self, text):
        self.tokens = tokens(text)
        self.at = 0

    def peek(self):
        return self.tokens[self.at] if self.at < len(self.tokens) else None

    def next(self, wanted=None):
        token = self.peek()
        if token is None or (wanted and token != wanted):
            raise SyntaxProblem(str(token))
        self.at += 1
        return token

    def whole(self):
        tree = self.sum()
        if self.peek() is not None:
            raise SyntaxProblem(self.peek())
        return tree

    def sum(self):
        return self.chain(self.product, "+-")

    def product(self):
        return self.chain(self.signed, "*/")

    def chain(self, part, signs):
        tree = part()
        while self.peek() and self.peek() in signs:
            tree = (self.next(), tree, part())
        return tree

    def signed(self):
        if self.peek() in ("+", "-"):
            return ("sign", self.next(), self.signed())
        return self.single()

    def single(self):
        token = self.next()
        if token == "(":
            tree = self.sum()
            self.next(")")
            return tree
        if token == "#REF!":
            return ("ref-error",)
        if token[0].isdigit() or token[0] == ".":
            return ("number", float(token) if "." in token else int(token))
        if token.upper() in FUNCTIONS and self.peek() == "(":
            self.next("(")
            arguments = [self.argument()]
            while self.peek() == ",":
                self.next()
                arguments.append(self.argument())
            self.next(")")
            return ("call", token.upper(), arguments)
        return ("cell", position(token))

    def argument(self):
        if self.at + 1 < len(self.tokens) and self.tokens[self.at + 1] == ":":
            first, _, last = self.next(), self.next(), self.next()
            if "#REF!" in (first, last):
                return ("ref-error",)
            return ("range", position(first), position(last))
        return self.sum()


def parse(text):
    """The tree of a formula, given without its =."""
    return _Reader(text).whole()

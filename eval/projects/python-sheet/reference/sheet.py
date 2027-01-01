"""A small spreadsheet. A cell is named by its column and row, for example B7."""
import csv
import math

from formula import REFERENCE, SyntaxProblem, column_name, column_number, parse, position


class CellError(Exception):
    """The value of a cell that cannot be worked out."""


class Sheet:
    def __init__(self):
        self._cells = {}
        self._values = {}

    def set(self, cell, text):
        """Writes into a cell: a number, a text, or a formula that starts with =. An empty text clears it."""
        self._put(position(cell), text)

    def text(self, cell):
        """What was written into the cell; empty when nothing was."""
        return self._cells.get(position(cell), "")

    def get(self, cell):
        """The value of a cell: a number, a text, None when it is empty, or an error such as #DIV/0!."""
        value = self._value(position(cell))
        return value.args[0] if isinstance(value, CellError) else value

    def copy(self, source, target):
        """Copies what was written; the cells of a formula move along, except where a $ keeps them."""
        (row, column), (to_row, to_column) = position(source), position(target)

        def moved(m):
            new_row = int(m[4]) + (0 if m[3] else to_row - row)
            new_column = column_number(m[2]) + (0 if m[1] else to_column - column)
            if new_row < 1 or new_column < 1:
                return "#REF!"
            return f"{m[1]}{m[2] if m[1] else column_name(new_column)}{m[3]}{new_row}"

        text = self.text(source)
        self._put((to_row, to_column), REFERENCE.sub(moved, text) if text.startswith("=") else text)

    def insert_row(self, row):
        """Puts an empty row in front of this one."""
        def moved(m):
            return f"{m[1]}{m[2]}{m[3]}{int(m[4]) + (int(m[4]) >= row)}"

        self._cells = {(r + (r >= row), c): REFERENCE.sub(moved, t) if t.startswith("=") else t for (r, c), t in self._cells.items()}
        self._values = {}

    def save(self, path):
        rows = max((r for r, _ in self._cells), default=0)
        columns = max((c for _, c in self._cells), default=0)
        with open(path, "w", newline="", encoding="utf-8") as file:
            csv.writer(file, quoting=csv.QUOTE_ALL).writerows([self._cells.get((r, c), "") for c in range(1, columns + 1)] for r in range(1, rows + 1))

    @classmethod
    def load(cls, path):
        sheet = cls()
        with open(path, newline="", encoding="utf-8") as file:
            for r, row in enumerate(csv.reader(file), 1):
                for c, text in enumerate(row, 1):
                    sheet._put((r, c), text)
        return sheet

    def _put(self, at, text):
        if text == "":
            self._cells.pop(at, None)
        else:
            self._cells[at] = text
        self._values = {}

    def _value(self, wanted):
        """Works out the cells a formula needs before the formula, without recursion: chains can be long."""
        open_cells, trees, stack = set(), {}, [wanted]
        while stack:
            at = stack[-1]
            if at in self._values:
                stack.pop()
                continue
            text = self._cells.get(at, "")
            if not text.startswith("="):
                self._values[at] = number(text) if text else None
                continue
            if at not in trees:
                try:
                    trees[at] = parse(text[1:])
                except SyntaxProblem:
                    self._values[at] = CellError("#SYNTAX!")
                    continue
                open_cells.add(at)
                missing = [c for c in needs(trees[at], self._cells) if c not in self._values]
                if any(c in open_cells for c in missing):
                    self._values[at] = CellError("#LOOP!")
                    open_cells.discard(at)
                    continue
                stack.extend(missing)
                continue
            missing = [c for c in needs(trees[at], self._cells) if c not in self._values]
            self._values[at] = CellError("#LOOP!") if missing else self._work_out(trees[at])
            open_cells.discard(at)
        return self._values[wanted]

    def _work_out(self, tree):
        try:
            return self._calculate(tree)
        except CellError as e:
            return e
        except (OverflowError, ValueError):
            return CellError("#VALUE!")

    def _calculate(self, tree):
        kind = tree[0]
        if kind == "number":
            return tree[1]
        if kind == "ref-error":
            raise CellError("#REF!")
        if kind == "cell":
            value = self._values.get(tree[1])
            if isinstance(value, CellError):
                raise value
            if isinstance(value, str):
                raise CellError("#VALUE!")
            return value or 0
        if kind == "sign":
            value = self._calculate(tree[2])
            return -value if tree[1] == "-" else value
        if kind == "call":
            return self._call(tree[1], [v for a in tree[2] for v in self._argument(a)])
        left, right = self._calculate(tree[1]), self._calculate(tree[2])
        if kind == "/":
            if right == 0:
                raise CellError("#DIV/0!")
            return left / right
        return left + right if kind == "+" else left - right if kind == "-" else left * right

    def _argument(self, tree):
        if tree[0] != "range":
            return [self._calculate(tree)]
        values = [self._values.get(at) for at in cells_of(tree, self._cells)]
        for value in values:
            if isinstance(value, CellError):
                raise value
        return [v for v in values if isinstance(v, (int, float))]

    @staticmethod
    def _call(name, values):
        if name == "AVG":
            if not values:
                raise CellError("#DIV/0!")
            return sum(values) / len(values)
        return sum(values) if name == "SUM" else (min if name == "MIN" else max)(values, default=0)


def cells_of(tree, cells):
    """The cells of a range that hold something, row by row."""
    (r1, c1), (r2, c2) = tree[1], tree[2]
    return sorted(at for at in cells if min(r1, r2) <= at[0] <= max(r1, r2) and min(c1, c2) <= at[1] <= max(c1, c2))


def needs(tree, cells):
    """The cells a formula uses."""
    kind = tree[0]
    if kind == "cell":
        return [tree[1]]
    if kind == "range":
        return cells_of(tree, cells)
    if kind in ("number", "ref-error"):
        return []
    parts = tree[2] if kind == "call" else [tree[2]] if kind == "sign" else tree[1:]
    return [at for part in parts for at in needs(part, cells)]


def number(text):
    """A text that is a number, as a number; any other text as it is."""
    for kind in (int, float):
        try:
            value = kind(text)
            return value if math.isfinite(value) else text
        except ValueError:
            pass
    return text

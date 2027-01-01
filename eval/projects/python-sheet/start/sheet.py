"""A small spreadsheet. A cell is named by its column and row, for example B7."""
import re

_SUM = re.compile(r"=\s*[A-Za-z]+\d+(\s*\+\s*[A-Za-z]+\d+)*\s*$")


class Sheet:
    def __init__(self):
        self._cells = {}

    def set(self, cell, text):
        """Writes into a cell: a number, a text, or a formula that starts with =. An empty text clears it."""
        if text == "":
            self._cells.pop(cell.upper(), None)
        else:
            self._cells[cell.upper()] = text

    def text(self, cell):
        """What was written into the cell; empty when nothing was."""
        return self._cells.get(cell.upper(), "")

    def get(self, cell):
        """The value of a cell: a number, a text, or None when it is empty."""
        text = self.text(cell)
        if text == "":
            return None
        if text.startswith("="):
            if not _SUM.match(text):
                raise ValueError("only sums of cells are known: " + text)
            return sum(self.get(name.strip()) or 0 for name in text[1:].split("+"))
        return number(text)


def number(text):
    """A text that is a number, as a number; any other text as it is."""
    for kind in (int, float):
        try:
            return kind(text)
        except ValueError:
            pass
    return text

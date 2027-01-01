import csv
import os
import tempfile
import unittest

from sheet import Sheet


def sheet_of(**cells):
    sheet = Sheet()
    for cell, text in cells.items():
        sheet.set(cell, text)
    return sheet


class HiddenSheetTest(unittest.TestCase):
    def value(self, formula, **cells):
        return sheet_of(**{**cells, "Z99": formula}).get("Z99")

    def test_hidden_order_of_calculation(self):
        self.assertEqual(7, self.value("=1+2*3"))
        self.assertEqual(9, self.value("=(1+2)*3"))
        self.assertEqual(2, self.value("=10-5-3"))
        self.assertEqual(4, self.value("=16/2/2"))
        self.assertEqual(-6, self.value("=2*-3"))
        self.assertEqual(1.5, self.value("= -A1 + 2 ", A1="0.5"))
        self.assertEqual(5, self.value("=B7+5"))

    def test_hidden_functions(self):
        cells = dict(A1="3", A2="1", B1="word", B2="8")
        self.assertEqual(12, self.value("=SUM(A1:B2)", **cells))
        self.assertEqual(1, self.value("=min(a1:b9)", **cells))
        self.assertEqual(20, self.value("=MAX(A1:B2, 4*5)", **cells))
        self.assertEqual(4, self.value("=AVG(A1:B2)", **cells))
        self.assertEqual(24, self.value("=SUM(A1:A2, B2)*2", **cells))
        self.assertEqual([0, 0, 0, "#DIV/0!"], [self.value(f"={f}(D1:D5)") for f in ("SUM", "MIN", "MAX", "AVG")])

    def test_hidden_syntax_errors(self):
        for formula in ("=", "=1+", "=(1", "=1)", "=1 2", "=NOPE(1)", "=A1:A2", "=SUM()", "=1&2"):
            self.assertEqual("#SYNTAX!", self.value(formula), formula)

    def test_hidden_other_errors_spread(self):
        sheet = sheet_of(A1="=1/0", A2="=A1+1", A3="=SUM(A1:A2)", B1="word", B2="=B1*2", B3="=1/C1")
        self.assertEqual(["#DIV/0!"] * 3, [sheet.get(c) for c in ("A1", "A2", "A3")])
        self.assertEqual(["#VALUE!", "#DIV/0!"], [sheet.get(c) for c in ("B2", "B3")])

    def test_hidden_loops(self):
        sheet = sheet_of(A1="=A1", B1="=B2+1", B2="=B3", B3="=B1", C1="=SUM(C1:C3)", D1="=B2")
        self.assertEqual(["#LOOP!"] * 6, [sheet.get(c) for c in ("A1", "B2", "B1", "B3", "C1", "D1")])
        sheet.set("B3", "5")
        self.assertEqual([6, 5, 5], [sheet.get(c) for c in ("B1", "B2", "D1")])

    def test_hidden_a_cell_used_twice_is_no_loop(self):
        sheet = sheet_of(A1="2", B1="=A1+1", B2="=A1+B1", C1="=B1+B2+B1")
        self.assertEqual(11, sheet.get("C1"))

    def test_hidden_values_are_current(self):
        sheet = sheet_of(A1="1", A2="=A1*2", A3="=SUM(A1:A2)")
        self.assertEqual(3, sheet.get("A3"))
        sheet.set("A1", "10")
        self.assertEqual(30, sheet.get("A3"))
        sheet.set("A1", "")
        self.assertEqual(0, sheet.get("A3"))

    def test_hidden_a_long_chain(self):
        sheet = sheet_of(A1="1")
        for row in range(2, 5001):
            sheet.set(f"A{row}", f"=A{row - 1}+1")
        self.assertEqual(5000, sheet.get("A5000"))

    def test_hidden_copy_moves_cells(self):
        sheet = sheet_of(B2="=A1*2 + SUM(A1:B1)", D4="plain A1")
        sheet.copy("B2", "D5")
        self.assertEqual("=C4*2 + SUM(C4:D4)", sheet.text("D5"))
        sheet.copy("D4", "E9")
        self.assertEqual("plain A1", sheet.text("E9"))
        sheet.copy("B2", "AB2")
        self.assertEqual("=AA1*2 + SUM(AA1:AB1)", sheet.text("AB2"))

    def test_hidden_copy_keeps_fixed_parts(self):
        sheet = sheet_of(B2="=$A1+A$1+$A$1+A1")
        sheet.copy("B2", "C3")
        self.assertEqual("=$A2+B$1+$A$1+B2", sheet.text("C3"))
        sheet.set("A1", "1")
        self.assertEqual(4, sheet.get("B2"))

    def test_hidden_copy_off_the_sheet(self):
        sheet = sheet_of(B2="=A1+5")
        sheet.copy("B2", "B1")
        self.assertEqual("=#REF!+5", sheet.text("B1"))
        self.assertEqual("#REF!", sheet.get("B1"))
        sheet.copy("B2", "A2")
        self.assertEqual("#REF!", sheet.get("A2"))

    def test_hidden_insert_row(self):
        sheet = sheet_of(A1="1", A2="2", A3="=A2+A$1", B1="=SUM(A$1:A$3)", B3="note A3")
        before = sheet.get("B1")
        sheet.insert_row(2)
        self.assertEqual(["1", "", "2", "=A3+A$1"], [sheet.text(f"A{r}") for r in range(1, 5)])
        self.assertEqual("=SUM(A$1:A$4)", sheet.text("B1"))
        self.assertEqual("note A3", sheet.text("B4"))
        self.assertEqual(before, sheet.get("B1"))
        sheet.set("A2", "100")
        self.assertEqual(before + 100, sheet.get("B1"))

    def test_hidden_insert_in_front_of_a_range(self):
        sheet = sheet_of(A2="2", A3="3", B1="=SUM(A2:A3)")
        sheet.insert_row(2)
        self.assertEqual("=SUM(A3:A4)", sheet.text("B1"))
        self.assertEqual(5, sheet.get("B1"))

    def test_hidden_save_and_load(self):
        texts = {"B1": "=C3*2", "C3": "1.50", "A2": 'a "b", c', "B3": "two\nlines"}
        sheet = sheet_of(**texts)
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "sheet.csv")
            sheet.save(path)
            with open(path, newline="", encoding="utf-8") as file:
                rows = list(csv.reader(file))
            again = Sheet.load(path)
        self.assertEqual("=C3*2", rows[0][1])
        self.assertEqual("1.50", rows[2][2])
        self.assertEqual(texts, {c: again.text(c) for c in texts})
        self.assertEqual("", again.text("A1"))
        self.assertEqual(3, again.get("B1"))

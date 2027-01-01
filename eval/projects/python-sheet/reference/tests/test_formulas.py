import os
import tempfile
import unittest

from sheet import Sheet


def sheet_of(**cells):
    sheet = Sheet()
    for cell, text in cells.items():
        sheet.set(cell, text)
    return sheet


class FormulaTest(unittest.TestCase):
    def test_order_of_calculation_and_functions(self):
        sheet = sheet_of(A1="2", A2="4", A3="x", B1="=-(A1+1)*2+A2/2", B2="=avg(A1:A9, 9)")
        self.assertEqual(-4, sheet.get("B1"))
        self.assertEqual(5, sheet.get("B2"))

    def test_errors_are_values(self):
        sheet = sheet_of(A1="=1+", A2="=1/0", A3="x", A4="=A3+1", A5="=A6", A6="=A5", A7="=SUM(A2:A3)")
        self.assertEqual(["#SYNTAX!", "#DIV/0!", "#VALUE!", "#LOOP!", "#LOOP!", "#DIV/0!"], [sheet.get(c) for c in ("A1", "A2", "A4", "A5", "A6", "A7")])

    def test_a_long_chain(self):
        sheet = sheet_of(A1="1")
        for row in range(2, 5001):
            sheet.set(f"A{row}", f"=A{row - 1}+1")
        self.assertEqual(5000, sheet.get("A5000"))
        sheet.set("A1", "2")
        self.assertEqual(5001, sheet.get("A5000"))

    def test_copy(self):
        sheet = sheet_of(B2="=A1 + $A1+B$2")
        sheet.copy("B2", "C4")
        self.assertEqual("=B3 + $A3+C$2", sheet.text("C4"))
        sheet.set("B5", "=A5*2")
        sheet.copy("B5", "A5")
        self.assertEqual("=#REF!*2", sheet.text("A5"))
        self.assertEqual("#REF!", sheet.get("A5"))

    def test_insert_row(self):
        sheet = sheet_of(A1="1", A2="2", B1="=SUM(A1:A2)", B2="=A$2")
        sheet.insert_row(2)
        self.assertEqual("=SUM(A1:A3)", sheet.text("B1"))
        self.assertEqual("=A$3", sheet.text("B3"))
        self.assertIsNone(sheet.get("A2"))

    def test_save_and_load(self):
        sheet = sheet_of(B2='say "hi", you', C1="=1+1")
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "s.csv")
            sheet.save(path)
            again = Sheet.load(path)
        self.assertEqual(['say "hi", you', "=1+1", ""], [again.text(c) for c in ("B2", "C1", "A1")])

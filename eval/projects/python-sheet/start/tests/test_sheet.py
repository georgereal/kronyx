import unittest

from sheet import Sheet


class SheetTest(unittest.TestCase):
    def test_numbers_texts_and_empty_cells(self):
        sheet = Sheet()
        sheet.set("A1", "4")
        sheet.set("a2", "2.5")
        sheet.set("A3", "total")
        self.assertEqual([4, 2.5, "total", None], [sheet.get(c) for c in ("A1", "A2", "A3", "A4")])
        sheet.set("A1", "")
        self.assertIsNone(sheet.get("A1"))

    def test_a_sum_of_cells(self):
        sheet = Sheet()
        sheet.set("A1", "4")
        sheet.set("B1", "=A1 + A1+C9")
        self.assertEqual(8, sheet.get("B1"))
        self.assertEqual("=A1 + A1+C9", sheet.text("B1"))


if __name__ == "__main__":
    unittest.main()

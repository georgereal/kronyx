import unittest

from plan import Job, box, noted, order, pages, product, runs, share, ways


class PlanTest(unittest.TestCase):
    def test_all(self):
        self.assertEqual(order([Job(3, "c"), Job(1, "a")]), ["a", "c"])
        self.assertEqual(runs("aab"), [("a", 2), ("b", 1)])
        self.assertEqual(product([2, 3]), 6)
        self.assertEqual(str(share("10", 3)), "3.33")
        self.assertEqual(pages(11, 5), 3)
        self.assertEqual(box("aaaa bbbb cccc"), "aaaa bbbb\ncccc")
        self.assertEqual(ways(5), 8)
        log = []
        with noted(log, "x"):
            pass
        self.assertEqual(log, ["start x", "end x"])

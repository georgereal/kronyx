import unittest

from stock import low


class LowTest(unittest.TestCase):
    def test_names_what_is_below_in_order(self):
        items = [{"name": "nut", "count": 5}, {"name": "washer", "count": 2}, {"name": "bolt", "count": 3}]
        self.assertEqual(low(items, 5), ["bolt", "washer"])


if __name__ == "__main__":
    unittest.main()

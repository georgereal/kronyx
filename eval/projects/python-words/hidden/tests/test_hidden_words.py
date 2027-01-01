import unittest

import wordtool


class HiddenWordsTest(unittest.TestCase):
    def top(self, text, n):
        return [tuple(p) for p in wordtool.top_words(text, n)]

    def test_hidden_most_frequent_first(self):
        self.assertEqual([("c", 3), ("b", 2)], self.top("a b b c c c", 2))

    def test_hidden_equal_ones_are_alphabetical(self):
        self.assertEqual([("ant", 1), ("bee", 1), ("cow", 1)], self.top("cow bee ant", 3))

    def test_hidden_case_and_signs(self):
        self.assertEqual([("yes", 3)], self.top("Yes, yes. YES!", 1))

    def test_hidden_fewer_words(self):
        self.assertEqual([("a", 1)], self.top("a", 10))
        self.assertEqual([], self.top("", 3))

    def test_hidden_below_one(self):
        self.assertEqual([], self.top("a b", 0))
        self.assertEqual([], self.top("a b", -1))

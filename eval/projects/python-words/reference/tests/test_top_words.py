import unittest

from wordtool import top_words


class TopWordsTest(unittest.TestCase):
    def test_most_frequent_first(self):
        self.assertEqual([("be", 2), ("to", 2), ("not", 1)], top_words("to be or not to be", 3))

    def test_short_text_and_no_words_asked(self):
        self.assertEqual([("one", 1)], top_words("one", 5))
        self.assertEqual([], top_words("one", 0))

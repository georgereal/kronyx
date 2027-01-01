import unittest

from wordtool import count, words


class WordToolTest(unittest.TestCase):
    def test_counts_words(self):
        self.assertEqual(6, count("To be, or not to be"))
        self.assertEqual(["it's", "me"], words("It's me!"))


if __name__ == "__main__":
    unittest.main()

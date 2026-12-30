import unittest

from rooms import times
from rooms.calendar import Booking, Calendar, Clash
from rooms.store import parse_line


class RoomsTest(unittest.TestCase):
    def test_reads_a_line(self):
        self.assertEqual(Booking("red", 540, 630, "Ada Byron"), parse_line("red 09:00 10:30 Ada Byron\n"))
        self.assertTrue(parse_line("red 09:00 10:30 hold Ada").hold)

    def test_refuses_what_is_no_time(self):
        for text in ("9", "09:7", "09:60", "25:00", "ab:cd"):
            with self.assertRaises(ValueError, msg=text):
                times.parse(text)

    def test_refuses_a_clash(self):
        calendar = Calendar([Booking("red", 540, 600, "Ada")])
        with self.assertRaises(Clash):
            calendar.add(Booking("red", 570, 630, "Bob"))
        calendar.add(Booking("blue", 570, 630, "Bob"))
        self.assertEqual(2, len(calendar.bookings))

    def test_finds_a_gap(self):
        calendar = Calendar([Booking("red", 540, 600, "Ada"), Booking("red", 660, 1080, "Bob")])
        self.assertEqual([(480, 540), (600, 660)], calendar.free("red"))


if __name__ == "__main__":
    unittest.main()

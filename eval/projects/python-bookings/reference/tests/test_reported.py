import contextlib
import io
import os
import tempfile
import unittest

from rooms import cli
from rooms.calendar import Booking, Calendar


def run(*args):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = cli.main(list(args))
    return code, out.getvalue(), err.getvalue()


def file_with(folder, name, text):
    path = os.path.join(folder, name)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    return path


class ReportedProblemsTest(unittest.TestCase):
    def test_back_to_back(self):
        calendar = Calendar([Booking("red", 540, 600, "Ada")])
        calendar.add(Booking("red", 600, 660, "Bob"))
        self.assertEqual(2, len(calendar.of("red")))

    def test_free_time_after_the_last_booking_and_around_a_hold_in_a_hold(self):
        calendar = Calendar([Booking("red", 540, 720, "Ada", True), Booking("red", 570, 600, "Bob", True)])
        self.assertEqual([(480, 540), (720, 1080)], calendar.free("red"))

    def test_calendars_are_apart(self):
        Calendar().add(Booking("red", 540, 600, "Ada"))
        self.assertEqual([], Calendar().bookings)

    def test_import_keeps_the_good_lines(self):
        with tempfile.TemporaryDirectory() as folder:
            day = file_with(folder, "day.txt", "red 09:00 10:00 Ada\n")
            more = file_with(folder, "more.txt", "blue 9 10:00 Bob\nblue 09:00 10:00 Bob\n")
            code, out, err = run("import", day, more)
        self.assertEqual((1, "added 1\n"), (code, out))
        self.assertIn(":1: not a time: 9", err)


if __name__ == "__main__":
    unittest.main()

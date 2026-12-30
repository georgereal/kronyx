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


DAY = "# Monday\nred 09:00 10:00 Ada\nred 13:00 14:00 hold Bob\n"


class HiddenRoomsTest(unittest.TestCase):
    def test_hidden_touching_bookings_on_both_sides(self):
        calendar = Calendar([Booking("red", 540, 600, "Ada")])
        calendar.add(Booking("red", 600, 660, "Bob"))
        calendar.add(Booking("red", 480, 540, "Cy"))
        with self.assertRaises(ValueError):
            calendar.add(Booking("red", 599, 601, "Di"))
        self.assertEqual(3, len(calendar.bookings))

    def test_hidden_one_minute_over_is_a_clash(self):
        calendar = Calendar([Booking("red", 540, 600, "Ada")])
        for start, end in ((599, 660), (500, 541), (550, 560), (500, 700)):
            with self.assertRaises(ValueError, msg=(start, end)):
                calendar.add(Booking("red", start, end, "Bob"))

    def test_hidden_free_until_closing(self):
        self.assertEqual([(480, 1080)], Calendar().free("red"))
        self.assertEqual([(480, 540), (600, 1080)], Calendar([Booking("red", 540, 600, "Ada")]).free("red"))
        self.assertEqual([(480, 540)], Calendar([Booking("red", 540, 1080, "Ada")]).free("red"))

    def test_hidden_free_with_holds_inside_holds(self):
        calendar = Calendar([Booking("red", 540, 720, "Ada", True), Booking("red", 570, 600, "Bob", True), Booking("red", 780, 840, "Cy")])
        self.assertEqual([(480, 540), (720, 780), (840, 1080)], calendar.free("red"))

    def test_hidden_bookings_past_closing(self):
        self.assertEqual([(480, 1020)], Calendar([Booking("red", 1020, 1200, "Ada")]).free("red"))

    def test_hidden_calendars_share_nothing(self):
        given = [Booking("red", 540, 600, "Ada")]
        first = Calendar()
        first.add(given[0])
        self.assertEqual([], Calendar().bookings)
        self.assertEqual(1, len(first.bookings))

    def test_hidden_import_reports_every_bad_line(self):
        with tempfile.TemporaryDirectory() as folder:
            day = file_with(folder, "day.txt", DAY)
            more = file_with(folder, "more.txt", "# more\nblue 08:00 09:00 Cy\nblue 08:00\n\nred 09:30 10:30 Di\nblue 11:00 10:00 Ed\nred 10:00 11:00 Fay\n")
            code, out, err = run("import", day, more)
            with open(day, encoding="utf-8") as f:
                saved = f.read()
        self.assertEqual((1, "added 2\n"), (code, out))
        said = [line for line in err.splitlines() if line.strip()]
        self.assertEqual(3, len(said), err)
        for line, number, reason in zip(said, "356", ("expected room", "taken 09:00-10:00", "ends before")):
            self.assertRegex(line.replace(more, ""), rf"\b{number}\b")
            self.assertIn(reason, line)
        self.assertIn("red 10:00 11:00 Fay\n", saved)
        self.assertIn("blue 08:00 09:00 Cy\n", saved)
        self.assertNotIn("Di", saved)

    def test_hidden_import_without_a_bad_line(self):
        with tempfile.TemporaryDirectory() as folder:
            day = file_with(folder, "day.txt", DAY)
            more = file_with(folder, "more.txt", "blue 08:00 09:00 Cy\n")
            self.assertEqual((0, "added 1\n", ""), run("import", day, more))
            self.assertEqual((0, "08:00-09:00\n10:00-13:00\n14:00-18:00\n", ""), run("free", day, "red"))

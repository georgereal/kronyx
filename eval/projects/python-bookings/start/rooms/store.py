"""Reads and writes booking files."""

from rooms import times
from rooms.calendar import Booking, Calendar


def parse_line(line):
    words = line.split()
    if len(words) < 4:
        raise ValueError(f"expected room, start, end and who: {line.strip()}")
    room, start, end, *who = words
    hold = who[0] == "hold"
    if hold:
        who = who[1:]
    return Booking(room, times.parse(start), times.parse(end), " ".join(who), hold)


def read(path):
    """The bookings of a file, in its order."""
    with open(path, encoding="utf-8") as lines:
        return [parse_line(line) for line in lines if line.strip() and not line.startswith("#")]


def load(path):
    calendar = Calendar()
    for booking in read(path):
        calendar.add(booking)
    return calendar


def save(path, calendar):
    with open(path, "w", encoding="utf-8") as out:
        for b in calendar.bookings:
            out.write(f"{b.room} {times.show(b.start)} {times.show(b.end)} {'hold ' if b.hold else ''}{b.who}\n")

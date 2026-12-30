"""The bookings of one day."""

from dataclasses import dataclass

from rooms import times


class Clash(ValueError):
    pass


@dataclass(frozen=True)
class Booking:
    room: str
    start: int
    end: int
    who: str
    hold: bool = False

    def __post_init__(self):
        if self.end <= self.start:
            raise ValueError(f"ends before it starts: {times.show(self.start)}-{times.show(self.end)}")


class Calendar:
    def __init__(self, bookings=()):
        self.bookings = list(bookings)

    def of(self, room):
        return sorted((b for b in self.bookings if b.room == room), key=lambda b: b.start)

    def add(self, booking):
        for other in self.of(booking.room):
            if other.hold and booking.hold:
                continue
            if booking.start < other.end and other.start < booking.end:
                raise Clash(f"{booking.room} is taken {times.show(other.start)}-{times.show(other.end)} by {other.who}")
        self.bookings.append(booking)

    def free(self, room):
        """The gaps between opening and closing time, as (start, end)."""
        gaps = []
        at = times.OPENS
        for b in self.of(room):
            if b.start > at:
                gaps.append((at, b.start))
            at = max(at, b.end)
        if at < times.CLOSES:
            gaps.append((at, times.CLOSES))
        return gaps

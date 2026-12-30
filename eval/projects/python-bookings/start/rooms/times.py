"""Times of a day as minutes since midnight."""

OPENS = 8 * 60
CLOSES = 18 * 60


def parse(text):
    hours, _, minutes = text.partition(":")
    if not (hours.isdigit() and minutes.isdigit() and len(minutes) == 2):
        raise ValueError(f"not a time: {text}")
    value = int(hours) * 60 + int(minutes)
    if int(minutes) > 59 or value > 24 * 60:
        raise ValueError(f"not a time: {text}")
    return value


def show(value):
    return f"{value // 60:02d}:{value % 60:02d}"

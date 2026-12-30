# rooms

Books rooms for one day. Times are written `HH:MM`.

    python3 -m rooms.cli free day.txt red            free time of the room red
    python3 -m rooms.cli import day.txt more.txt     adds the bookings of more.txt to day.txt

A file has one booking a line: room, start, end and who, for example `red 09:00 10:30 Ada`. A line starting with `#` is a
comment. Two people may hold the same room when both write `hold` before the name: `red 09:00 12:00 hold Ada`.

Tests: `python3 -m unittest discover -s tests`

import sys

from rooms import store, times


def free(path, room):
    for start, end in store.load(path).free(room):
        print(f"{times.show(start)}-{times.show(end)}")
    return 0


def import_(path, more):
    calendar = store.load(path)
    added = 0
    skipped = 0
    for number, line in store.lines_of(more):
        try:
            calendar.add(store.parse_line(line))
            added += 1
        except ValueError as e:
            print(f"{more}:{number}: {e}", file=sys.stderr)
            skipped += 1
    store.save(path, calendar)
    print(f"added {added}")
    return 1 if skipped else 0


COMMANDS = {"free": free, "import": import_}


def main(args):
    if len(args) != 3 or args[0] not in COMMANDS:
        print("usage: rooms.cli free FILE ROOM | import FILE MORE", file=sys.stderr)
        return 2
    return COMMANDS[args[0]](*args[1:])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

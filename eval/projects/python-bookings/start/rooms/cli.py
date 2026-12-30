import sys

from rooms import store, times


def free(path, room):
    for start, end in store.load(path).free(room):
        print(f"{times.show(start)}-{times.show(end)}")
    return 0


def import_(path, more):
    calendar = store.load(path)
    added = 0
    for booking in store.read(more):
        calendar.add(booking)
        added += 1
    store.save(path, calendar)
    print(f"added {added}")
    return 0


COMMANDS = {"free": free, "import": import_}


def main(args):
    if len(args) != 3 or args[0] not in COMMANDS:
        print("usage: rooms.cli free FILE ROOM | import FILE MORE", file=sys.stderr)
        return 2
    return COMMANDS[args[0]](*args[1:])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

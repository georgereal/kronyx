from stock import low


def report(items, limit):
    names = low(items, limit)
    return f"LOW ({len(names)}): {', '.join(names)}" if names else "Nothing is low"

def low(items, limit):
    """The names of the items with fewer than `limit` left, in alphabetical order."""
    return sorted(i["name"] for i in items if i["count"] < limit)

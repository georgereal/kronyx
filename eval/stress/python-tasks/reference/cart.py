def total(items):
    """The price of all items: dicts with price and count."""
    result = 0
    for i in range(len(items)):
        result += items[i]["price"] * items[i]["count"]
    return result

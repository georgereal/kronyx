import json


def read_items(path):
    """The items of a stock file: a JSON list of {"name": "bolt", "count": 3}."""
    with open(path, encoding="utf-8") as f:
        return json.load(f)

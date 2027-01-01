import argparse
import json

from items import read_items
from report import report


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("file")
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    limit = args.limit
    if limit is None:
        try:
            with open("limits.json", encoding="utf-8") as f:
                limit = json.load(f)["limit"]
        except FileNotFoundError:
            limit = 10
    print(report(read_items(args.file), limit))


if __name__ == "__main__":
    main()

"""Adds up sales by region."""
import sys

import pandas as pd


def load(path):
    """The sales of a CSV file, one row for each order."""
    sales = pd.read_csv(path)
    sales["day"] = pd.to_datetime(sales["day"], format="%Y-%m-%d")
    return sales


def by_region(sales):
    """The revenue of each region."""
    revenue = sales["units"] * sales["price"]
    return revenue.groupby(sales["region"]).sum()


if __name__ == "__main__":
    print(by_region(load(sys.argv[1])).to_string())

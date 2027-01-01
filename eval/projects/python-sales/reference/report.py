"""Adds up sales by region, month and product."""
import os
import sys

import pandas as pd

COLUMNS = ["order", "day", "region", "product", "units", "price"]


def _rows(path):
    """A file as texts, each row with its line in the file."""
    with open(path, encoding="utf-8-sig") as f:
        sep = ";" if ";" in f.readline() else ","
    rows = pd.read_csv(path, sep=sep, dtype=str, keep_default_na=False, skip_blank_lines=False, encoding="utf-8-sig")
    rows.columns = [c.strip().lower() for c in rows.columns]
    rows = rows[COLUMNS].apply(lambda c: c.str.strip())
    if sep == ";":
        rows["price"] = rows["price"].str.replace(",", ".", regex=False)
    rows["line"] = range(2, len(rows) + 2)
    return rows[(rows[COLUMNS] != "").any(axis=1)]


def _read(path):
    """The values of a file, and for each row the columns that cannot be used."""
    rows = _rows(path)
    day = pd.to_datetime(rows["day"], format="%Y-%m-%d", errors="coerce")
    day = day.fillna(pd.to_datetime(rows["day"], format="%d.%m.%Y", errors="coerce"))
    units = pd.to_numeric(rows["units"], errors="coerce")
    price = pd.to_numeric(rows["price"], errors="coerce")
    bad = pd.DataFrame({
        "day": day.isna(),
        "region": rows["region"] == "",
        "product": rows["product"] == "",
        "units": ~((units > 0) & (units % 1 == 0)),
        "price": ~(price >= 0),
    })
    return rows.assign(order=pd.to_numeric(rows["order"], errors="coerce"), day=day, units=units, price=price), bad


def _paths(paths):
    return [paths] if isinstance(paths, (str, os.PathLike)) else list(paths)


def load(paths):
    """The usable sales of one file or of several, one row for each order."""
    parts = []
    for path in _paths(paths):
        rows, bad = _read(path)
        parts.append(rows[~bad.any(axis=1)])
    sales = pd.concat(parts)[COLUMNS].drop_duplicates("order", keep="last").reset_index(drop=True)
    return sales.astype({"order": int, "units": int, "price": float})


def problems(paths):
    """The rows that are left out: file name, line, and the first column that cannot be used."""
    found = []
    for path in _paths(paths):
        rows, bad = _read(path)
        for i in rows.index[bad.any(axis=1)]:
            found.append((os.path.basename(path), int(rows.at[i, "line"]), bad.columns[bad.loc[i]][0]))
    return found


def _revenue(sales):
    return sales["units"] * sales["price"]


def by_region(sales):
    """The revenue of each region."""
    return _revenue(sales).groupby(sales["region"]).sum()


def monthly(sales):
    """The revenue of each month and region."""
    month = sales["day"].dt.to_period("M")
    table = _revenue(sales).groupby([month, sales["region"]]).sum().unstack(fill_value=0)
    if len(table):
        table = table.reindex(pd.period_range(table.index.min(), table.index.max(), freq="M"), fill_value=0)
    table.index = table.index.astype(str)
    return table.sort_index(axis=1).astype(float).round(2)


def top(sales, n=3):
    """The products with the most revenue in each region."""
    sums = _revenue(sales).groupby([sales["region"], sales["product"]]).sum().round(2).reset_index(name="revenue")
    sums = sums.sort_values(["region", "revenue", "product"], ascending=[True, False, True])
    return {region: list(rows["product"][:n]) for region, rows in sums.groupby("region")}


if __name__ == "__main__":
    print(by_region(load(sys.argv[1:])).to_string())

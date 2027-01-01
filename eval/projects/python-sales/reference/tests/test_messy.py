import pandas as pd
import pytest

from report import load, monthly, problems, top

FILES = ["data/january.csv", "data/march.csv"]


@pytest.fixture
def sales():
    return load(FILES)


def test_both_forms_of_a_file(sales):
    assert list(sales["price"]) == [10.5, 120.0, 45.5]
    assert sales["day"][1] == pd.Timestamp("2026-01-09")


def test_bad_rows_are_named():
    assert problems(FILES) == [("january.csv", 4, "region"), ("january.csv", 5, "units"), ("march.csv", 4, "day")]


def test_the_last_row_of_an_order_counts(sales):
    assert list(sales["order"]) == [101, 102, 201]
    assert sales["units"][1] == 2


def test_monthly_has_the_months_without_sales(sales):
    table = monthly(sales)
    assert list(table.index) == ["2026-01", "2026-02", "2026-03"]
    assert table.loc["2026-02"].tolist() == [0, 0]


def test_top(sales):
    assert top(sales, 1) == {"North": ["Chair"], "South": ["Desk"]}

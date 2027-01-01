import pandas as pd
import pytest

from report import by_region, load, monthly, problems, top

HEAD = "order,day,region,product,units,price\n"


@pytest.fixture
def write(tmp_path):
    def _write(name, text):
        path = tmp_path / name
        path.write_text(text, encoding="utf-8")
        return path
    return _write


@pytest.fixture
def messy(write):
    return [
        write("a.csv", HEAD + "1,2026-01-05,North,Lamp,2,10.50\n2,2026-01-09,South,Desk,1,120\n3,2026-01-20,  ,Desk,1,119\n4,2026-01-21,North,Chair,two,45\n"),
        write("b.csv", "Order; DAY ;Region;Product;Units;Price\n2;09.01.2026;South;Desk;2;120,00\n5;02.03.2026;North;Chair;4;45,50\n6;31.02.2026;South;Lamp;1;10,50\n7;03.03.2026;East;Lamp;0;x\n"),
    ]


def test_hidden_semicolon_comma_and_names(messy):
    sales = load(messy[1])
    assert list(sales.columns) == ["order", "day", "region", "product", "units", "price"]
    assert list(sales["price"]) == [120.0, 45.5]
    assert list(sales["day"]) == [pd.Timestamp("2026-01-09"), pd.Timestamp("2026-03-02")]


def test_hidden_types_and_numbering(messy):
    sales = load(messy)
    assert list(sales.index) == list(range(len(sales)))
    assert pd.api.types.is_integer_dtype(sales["units"])
    assert pd.api.types.is_datetime64_any_dtype(sales["day"])
    assert pd.api.types.is_float_dtype(sales["price"])


def test_hidden_one_path_as_text(messy):
    assert len(load(str(messy[0]))) == 2


def test_hidden_problems(messy):
    assert [tuple(p) for p in problems(messy)] == [("a.csv", 4, "region"), ("a.csv", 5, "units"), ("b.csv", 4, "day"), ("b.csv", 5, "units")]


def test_hidden_problems_first_column_and_limits(write):
    path = write("c.csv", HEAD + "1,2026-13-01,,Lamp,1,1\n2,2026-01-01,North,Lamp,1.5,1\n3,2026-01-01,North,Lamp,-1,1\n4,2026-01-01,North,Lamp,1,-0.01\n5,2026-01-01,North,Lamp,1,0\n6,2026-01-01,North,,1,\n")
    assert [tuple(p) for p in problems(path)] == [("c.csv", 2, "day"), ("c.csv", 3, "units"), ("c.csv", 4, "units"), ("c.csv", 5, "price"), ("c.csv", 7, "product")]
    assert list(load(path)["order"]) == [5]


def test_hidden_last_usable_row_counts(messy, write):
    sales = load(messy)
    assert list(sales["order"]) == [1, 2, 5]
    assert sales["units"][1] == 2
    later = write("d.csv", HEAD + "1,2026-04-01,North,Lamp,zero,1\n5,2026-04-02,West,Bed,1,300\n9,2026-04-03,West,Bed,1,300\n5,2026-04-04,West,Bed,1,310\n")
    sales = load([*messy, later])
    assert list(sales["order"]) == [1, 2, 9, 5]
    assert list(sales["price"]) == [10.5, 120.0, 300.0, 310.0]


def test_hidden_monthly(messy):
    table = monthly(load(messy))
    assert [str(m) for m in table.index] == ["2026-01", "2026-02", "2026-03"]
    assert list(table.columns) == ["North", "South"]
    assert table.to_numpy().tolist() == [[21.0, 240.0], [0.0, 0.0], [182.0, 0.0]]


def test_hidden_monthly_is_rounded_and_passes_the_year(write):
    table = monthly(load(write("e.csv", HEAD + "1,2025-12-31,B,Lamp,3,0.335\n2,2026-01-01,A,Lamp,3,0.1\n")))
    assert [str(m) for m in table.index] == ["2025-12", "2026-01"]
    assert list(table.columns) == ["A", "B"]
    assert table["A"].tolist() == [0.0, 0.3]
    assert table["B"].tolist() in ([1.0, 0.0], [1.01, 0.0])


def test_hidden_top(write):
    rows = ["1,2026-01-01,North,Desk,1,100", "2,2026-01-01,North,Bed,2,50", "3,2026-01-02,North,Lamp,1,10", "4,2026-01-02,North,Lamp,1,95", "5,2026-01-02,North,Rug,1,1", "6,2026-01-03,East,Rug,1,1"]
    sales = load(write("f.csv", HEAD + "\n".join(rows) + "\n"))
    assert {k: list(v) for k, v in dict(top(sales)).items()} == {"East": ["Rug"], "North": ["Lamp", "Bed", "Desk"]}
    assert list(dict(top(sales, 1))["North"]) == ["Lamp"]


def test_hidden_by_region_still_works(messy):
    assert by_region(load(messy)).to_dict() == {"North": 203.0, "South": 240.0}

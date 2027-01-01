import pandas as pd
import pytest

from report import by_region, load


@pytest.fixture
def january(tmp_path):
    path = tmp_path / "january.csv"
    path.write_text("order,day,region,product,units,price\n1,2026-01-05,North,Lamp,2,10.50\n2,2026-01-09,South,Desk,1,120\n3,2026-01-20,North,Desk,1,119.00\n")
    return path


def test_load(january):
    sales = load(january)
    assert list(sales["region"]) == ["North", "South", "North"]
    assert sales["day"][0] == pd.Timestamp("2026-01-05")


def test_by_region(january):
    assert by_region(load(january)).to_dict() == {"North": 140.0, "South": 120.0}

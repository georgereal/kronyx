from stock import low
assert low([{"name": "nut", "count": 5}, {"name": "washer", "count": 2}, {"name": "bolt", "count": 3}], 5) == ["bolt", "washer"]
assert low([], 5) == []

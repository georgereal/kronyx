import heapq
import math
import textwrap
from contextlib import contextmanager
from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal
from functools import lru_cache, reduce
from itertools import groupby

from money import rounded


@dataclass(order=True)
class Job:
    due: int
    name: str = field(compare=False)


@lru_cache(maxsize=None)
def ways(n):
    return 1 if n < 2 else ways(n - 1) + ways(n - 2)


@contextmanager
def noted(log, name):
    log.append("start " + name)
    yield
    log.append("end " + name)


def order(jobs):
    heap = []
    for j in jobs:
        heapq.heappush(heap, j)
    return [heapq.heappop(heap).name for _ in range(len(heap))]


def runs(items):
    return [(k, len(list(g))) for k, g in groupby(items)]


def product(ns):
    return reduce(lambda a, b: a * b, ns, 1)


def share(total, people):
    return rounded(Decimal(total) / people, ROUND_HALF_UP)


def pages(n, size):
    return math.ceil(n / size)


def box(text):
    return textwrap.fill(text, 10)

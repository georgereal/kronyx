package com.example.warehouse;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.Iterator;
import java.util.List;

/** Units of one kind, the oldest first. */
final class Lots {
    record Lot(int quantity, long unitCost) {
    }

    private final Deque<Lot> lots = new ArrayDeque<>();

    static long cost(List<Lot> lots) {
        return lots.stream().mapToLong(l -> l.quantity() * l.unitCost()).sum();
    }

    void add(Lot lot) {
        lots.addLast(lot);
    }

    int quantity() {
        return lots.stream().mapToInt(Lot::quantity).sum();
    }

    long value() {
        return cost(List.copyOf(lots));
    }

    /** The oldest units, taken out. There must be enough. */
    List<Lot> take(int quantity) {
        List<Lot> taken = new ArrayList<>();
        for (int left = quantity; left > 0; ) {
            Lot first = lots.removeFirst();
            int n = Math.min(left, first.quantity());
            taken.add(new Lot(n, first.unitCost()));
            if (n < first.quantity()) lots.addFirst(new Lot(first.quantity() - n, first.unitCost()));
            left -= n;
        }
        return taken;
    }

    /** The newest units, taken out; they keep their order. */
    List<Lot> takeLast(int quantity) {
        List<Lot> kept = take(quantity() - quantity);
        List<Lot> taken = new ArrayList<>(lots);
        lots.clear();
        lots.addAll(kept);
        return taken;
    }

    void putInFront(List<Lot> back) {
        for (Iterator<Lot> i = new ArrayDeque<>(back).descendingIterator(); i.hasNext(); ) lots.addFirst(i.next());
    }
}

package com.example.shop;

import com.example.shop.Order.Status;
import java.time.Clock;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

@Service
public class OrderService {
    public record Placed(Order order, boolean isNew) {
    }

    public record Page(List<Order> items, int page, int pages, int total) {
    }

    private static final int MAX_SIZE = 50;

    private final TreeMap<Long, Order> orders = new TreeMap<>();
    private final Map<String, Long> keys = new HashMap<>();
    private final Clock clock;
    private final Stock stock;

    public OrderService(Clock clock, Stock stock) {
        this.clock = clock;
        this.stock = stock;
    }

    public synchronized Placed place(List<Order.Item> items, String key) {
        if (items == null || items.isEmpty()) throw new ShopException(HttpStatus.BAD_REQUEST, "an order needs items");
        for (Order.Item item : items) {
            if (item == null || item.sku() == null || item.quantity() < 1) throw new ShopException(HttpStatus.BAD_REQUEST, "an item needs a sku and a quantity of at least 1");
        }
        Order before = key == null ? null : orders.get(keys.getOrDefault(key, -1L));
        if (before != null) {
            if (!before.items().equals(items)) throw new ShopException(HttpStatus.UNPROCESSABLE_ENTITY, "the key was used for other items");
            return new Placed(before, false);
        }
        stock.take(items);
        Order order = Order.placed(orders.size() + 1L, items, clock.instant());
        orders.put(order.id(), order);
        if (key != null) keys.put(key, order.id());
        return new Placed(order, true);
    }

    public synchronized Order find(long id) {
        Order order = orders.get(id);
        if (order == null) throw new ShopException(HttpStatus.NOT_FOUND, "order " + id + " not found");
        return order;
    }

    public Order pay(long id) {
        return change(id, Status.PAID, Set.of(Status.NEW));
    }

    public Order ship(long id) {
        return change(id, Status.SHIPPED, Set.of(Status.PAID));
    }

    public synchronized Order cancel(long id) {
        Order order = change(id, Status.CANCELLED, Set.of(Status.NEW, Status.PAID));
        stock.giveBack(order.items());
        return order;
    }

    public synchronized Page list(Status status, int page, int size) {
        if (page < 0) throw new ShopException(HttpStatus.BAD_REQUEST, "page is at least 0");
        if (size < 1 || size > MAX_SIZE) throw new ShopException(HttpStatus.BAD_REQUEST, "size is 1 to " + MAX_SIZE);
        List<Order> all = orders.values().stream().filter(o -> status == null || o.status() == status).toList();
        List<Order> items = all.stream().skip((long) page * size).limit(size).toList();
        return new Page(items, page, (all.size() + size - 1) / size, all.size());
    }

    private synchronized Order change(long id, Status next, Set<Status> from) {
        Order order = find(id);
        if (!from.contains(order.status())) throw new ShopException(HttpStatus.CONFLICT, "order " + id + " is " + order.status());
        Order changed = order.with(next, clock.instant());
        orders.put(id, changed);
        return changed;
    }
}

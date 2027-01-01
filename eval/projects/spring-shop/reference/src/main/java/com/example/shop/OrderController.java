package com.example.shop;

import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/orders")
public class OrderController {
    public record NewOrder(List<Order.Item> items) {
    }

    private final OrderService service;

    public OrderController(OrderService service) {
        this.service = service;
    }

    @PostMapping
    public ResponseEntity<Order> place(@RequestBody NewOrder body, @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        OrderService.Placed placed = service.place(body.items(), key);
        return ResponseEntity.status(placed.isNew() ? HttpStatus.CREATED : HttpStatus.OK).body(placed.order());
    }

    @GetMapping
    public OrderService.Page all(@RequestParam(name = "status", required = false) Order.Status status,
            @RequestParam(name = "page", defaultValue = "0") int page, @RequestParam(name = "size", defaultValue = "20") int size) {
        return service.list(status, page, size);
    }

    @GetMapping("/{id}")
    public Order one(@PathVariable("id") long id) {
        return service.find(id);
    }

    @PostMapping("/{id}/pay")
    public Order pay(@PathVariable("id") long id) {
        return service.pay(id);
    }

    @PostMapping("/{id}/ship")
    public Order ship(@PathVariable("id") long id) {
        return service.ship(id);
    }

    @PostMapping("/{id}/cancel")
    public Order cancel(@PathVariable("id") long id) {
        return service.cancel(id);
    }
}

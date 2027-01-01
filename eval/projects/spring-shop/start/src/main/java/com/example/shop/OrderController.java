package com.example.shop;

import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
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
    public ResponseEntity<Order> place(@RequestBody NewOrder body) {
        return ResponseEntity.status(HttpStatus.CREATED).body(service.place(body.items()));
    }

    @GetMapping("/{id}")
    public ResponseEntity<Order> one(@PathVariable("id") long id) {
        return ResponseEntity.of(service.find(id));
    }
}

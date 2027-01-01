package com.example.rooms;

import java.util.List;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/rooms")
public class RoomController {
    public record Room(String name, int seats) {
    }

    private static final List<Room> ROOMS = List.of(new Room("Oak", 4), new Room("Birch", 8), new Room("Elm", 20));

    @GetMapping
    public List<Room> all() {
        return ROOMS;
    }
}

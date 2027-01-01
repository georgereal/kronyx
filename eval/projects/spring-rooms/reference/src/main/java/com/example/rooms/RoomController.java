package com.example.rooms;

import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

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

    @GetMapping("/{name}")
    public Room one(@PathVariable("name") String name) {
        return ROOMS.stream().filter(r -> r.name().equalsIgnoreCase(name)).findFirst()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }
}

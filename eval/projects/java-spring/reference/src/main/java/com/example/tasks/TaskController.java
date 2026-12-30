package com.example.tasks;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.LocalDate;
import java.util.List;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/tasks")
public class TaskController {
    public record NewTask(String title, LocalDate due) {
    }

    private final TaskService service;

    public TaskController(TaskService service) {
        this.service = service;
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    public Task create(@RequestBody NewTask body) {
        return service.create(body.title(), body.due());
    }

    @GetMapping
    public List<Task> all(@RequestParam(name = "done", required = false) Boolean done,
            @RequestParam(name = "dueBefore", required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate dueBefore) {
        return service.list(done, dueBefore);
    }

    @GetMapping("/{id}")
    public Task one(@PathVariable("id") long id) {
        return service.get(id);
    }

    @PatchMapping("/{id}")
    public Task change(@PathVariable("id") long id, @RequestBody JsonNode body) {
        return service.change(id, body);
    }
}

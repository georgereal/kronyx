package com.example.tasks;

import java.time.LocalDate;
import java.util.List;
import java.util.Optional;
import org.springframework.stereotype.Service;

@Service
public class TaskService {
    private final TaskRepository repository;

    public TaskService(TaskRepository repository) {
        this.repository = repository;
    }

    public Task create(String title, LocalDate due) {
        return repository.save(new Task(repository.nextId(), title, false, due));
    }

    public Optional<Task> find(long id) {
        return repository.find(id);
    }

    public List<Task> all() {
        return repository.all();
    }
}

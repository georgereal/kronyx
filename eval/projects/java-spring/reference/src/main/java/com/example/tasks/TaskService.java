package com.example.tasks;

import com.fasterxml.jackson.databind.JsonNode;
import java.time.LocalDate;
import java.util.List;
import org.springframework.stereotype.Service;

@Service
public class TaskService {
    private static final int MAX_TITLE = 80;

    private final TaskRepository repository;

    public TaskService(TaskRepository repository) {
        this.repository = repository;
    }

    public Task create(String title, LocalDate due) {
        checkTitle(title);
        return repository.save(new Task(repository.nextId(), title, false, due));
    }

    public Task get(long id) {
        return repository.find(id).orElseThrow(() -> new TaskNotFoundException(id));
    }

    /** Fields that are not in the body stay as they are; a due date of null takes it away. */
    public Task change(long id, JsonNode body) {
        Task task = get(id);
        String title = body.has("title") ? body.get("title").asText(null) : task.title();
        boolean done = body.has("done") ? body.get("done").asBoolean() : task.done();
        LocalDate due = !body.has("due") ? task.due() : body.get("due").isNull() ? null : LocalDate.parse(body.get("due").asText());
        checkTitle(title);
        return repository.save(new Task(id, title, done, due));
    }

    public List<Task> list(Boolean done, LocalDate dueBefore) {
        return repository.all().stream()
                .filter(t -> done == null || t.done() == done)
                .filter(t -> dueBefore == null || (t.due() != null && t.due().isBefore(dueBefore)))
                .toList();
    }

    private static void checkTitle(String title) {
        if (title == null || title.isBlank()) throw new IllegalArgumentException("title is required");
        if (title.length() > MAX_TITLE) throw new IllegalArgumentException("title is longer than " + MAX_TITLE + " characters");
    }
}

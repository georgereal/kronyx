package com.example.tasks;

import static org.hamcrest.Matchers.contains;
import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.hasSize;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

@SpringBootTest(properties = "context=hidden")
@AutoConfigureMockMvc
@DirtiesContext(classMode = DirtiesContext.ClassMode.BEFORE_EACH_TEST_METHOD)
class HiddenTaskApiTest {
    @Autowired
    MockMvc http;

    private ResultActions send(MockHttpServletRequestBuilder request, String json) throws Exception {
        return http.perform(request.contentType(MediaType.APPLICATION_JSON).content(json));
    }

    private void add(String json) throws Exception {
        send(post("/tasks"), json).andExpect(status().isCreated());
    }

    @Test
    void patchChangesOnlyWhatIsSent() throws Exception {
        add("{\"title\":\"Milk\",\"due\":\"2026-04-01\"}");
        send(patch("/tasks/1"), "{\"done\":true}").andExpect(status().isOk()).andExpect(jsonPath("$.title").value("Milk"))
                .andExpect(jsonPath("$.done").value(true)).andExpect(jsonPath("$.due").value("2026-04-01"));
        send(patch("/tasks/1"), "{\"title\":\"Oat milk\"}").andExpect(status().isOk());
        http.perform(get("/tasks/1")).andExpect(jsonPath("$.title").value("Oat milk")).andExpect(jsonPath("$.done").value(true));
    }

    @Test
    void patchWithNullTakesTheDateAway() throws Exception {
        add("{\"title\":\"Milk\",\"due\":\"2026-04-01\"}");
        send(patch("/tasks/1"), "{\"due\":null}").andExpect(status().isOk());
        http.perform(get("/tasks/1")).andExpect(jsonPath("$.due").value(org.hamcrest.Matchers.nullValue())).andExpect(jsonPath("$.title").value("Milk"));
    }

    @Test
    void unknownTaskIsA404() throws Exception {
        http.perform(get("/tasks/7")).andExpect(status().isNotFound()).andExpect(jsonPath("$.error").value("task 7 not found"));
        send(patch("/tasks/7"), "{\"done\":true}").andExpect(status().isNotFound()).andExpect(jsonPath("$.error").value("task 7 not found"));
    }

    @Test
    void badTitleIsA400AndStoresNothing() throws Exception {
        for (String title : new String[] {"", "  ", "x".repeat(81)}) {
            send(post("/tasks"), "{\"title\":\"" + title + "\"}").andExpect(status().isBadRequest()).andExpect(jsonPath("$.error").value(containsString("title")));
        }
        send(post("/tasks"), "{}").andExpect(status().isBadRequest()).andExpect(jsonPath("$.error").value(containsString("title")));
        http.perform(get("/tasks")).andExpect(jsonPath("$", hasSize(0)));
        add("{\"title\":\"" + "x".repeat(80) + "\"}");
    }

    @Test
    void badPatchChangesNothing() throws Exception {
        add("{\"title\":\"Milk\"}");
        send(patch("/tasks/1"), "{\"done\":true,\"title\":\" \"}").andExpect(status().isBadRequest()).andExpect(jsonPath("$.error").value(containsString("title")));
        http.perform(get("/tasks/1")).andExpect(jsonPath("$.done").value(false)).andExpect(jsonPath("$.title").value("Milk"));
    }

    @Test
    void theListIsFiltered() throws Exception {
        add("{\"title\":\"a\",\"due\":\"2026-04-01\"}");
        add("{\"title\":\"b\",\"due\":\"2026-05-01\"}");
        add("{\"title\":\"c\"}");
        add("{\"title\":\"d\",\"due\":\"2026-04-02\"}");
        send(patch("/tasks/1"), "{\"done\":true}").andExpect(status().isOk());
        http.perform(get("/tasks").param("done", "false")).andExpect(jsonPath("$[*].title", contains("b", "c", "d")));
        http.perform(get("/tasks").param("dueBefore", "2026-05-01")).andExpect(jsonPath("$[*].title", contains("a", "d")));
        http.perform(get("/tasks").param("dueBefore", "2026-05-01").param("done", "true")).andExpect(jsonPath("$[*].title", contains("a")));
        http.perform(get("/tasks")).andExpect(jsonPath("$[*].title", contains("a", "b", "c", "d")));
    }
}

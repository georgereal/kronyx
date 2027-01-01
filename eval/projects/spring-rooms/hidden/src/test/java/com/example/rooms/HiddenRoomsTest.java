package com.example.rooms;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.web.servlet.MockMvc;

@SpringBootTest
@AutoConfigureMockMvc
class HiddenRoomsTest {
    @Autowired
    MockMvc http;

    @Test
    void hiddenOneRoom() throws Exception {
        http.perform(get("/rooms/Elm")).andExpect(status().isOk())
                .andExpect(jsonPath("$.name").value("Elm")).andExpect(jsonPath("$.seats").value(20));
    }

    @Test
    void hiddenAnyCase() throws Exception {
        http.perform(get("/rooms/oAK")).andExpect(status().isOk()).andExpect(jsonPath("$.name").value("Oak"));
    }

    @Test
    void hiddenUnknownRoom() throws Exception {
        http.perform(get("/rooms/Oa")).andExpect(status().isNotFound());
        http.perform(get("/rooms")).andExpect(status().isOk()).andExpect(jsonPath("$[2].seats").value(20));
    }
}

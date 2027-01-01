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
class OneRoomTest {
    @Autowired
    MockMvc http;

    @Test
    void findsARoomByName() throws Exception {
        http.perform(get("/rooms/birch")).andExpect(status().isOk()).andExpect(jsonPath("$.seats").value(8));
    }

    @Test
    void anUnknownRoomIsNotFound() throws Exception {
        http.perform(get("/rooms/Ash")).andExpect(status().isNotFound());
    }
}

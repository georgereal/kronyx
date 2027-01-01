package com.example.shop;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;

@SpringBootTest
@AutoConfigureMockMvc
class ShopTest {
    @Autowired
    MockMvc http;

    @Test
    void placesAnOrder() throws Exception {
        http.perform(post("/orders").contentType(MediaType.APPLICATION_JSON).content("{\"items\":[{\"sku\":\"pen\",\"quantity\":2}]}"))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.id").isNumber())
                .andExpect(jsonPath("$.items[0].sku").value("pen"))
                .andExpect(jsonPath("$.placed").exists());
    }

    @Test
    void showsTheStock() throws Exception {
        http.perform(get("/stock/lamp")).andExpect(status().isOk()).andExpect(jsonPath("$.quantity").value(2));
    }
}

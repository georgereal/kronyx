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
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

/** A context of its own: the orders here use up the stock. */
@SpringBootTest(properties = "shop.test=rules")
@AutoConfigureMockMvc
@DirtiesContext(classMode = DirtiesContext.ClassMode.BEFORE_EACH_TEST_METHOD)
class OrderRulesTest {
    @Autowired
    MockMvc http;

    private ResultActions place(String sku, int quantity, String key) throws Exception {
        var request = post("/orders").contentType(MediaType.APPLICATION_JSON).content("{\"items\":[{\"sku\":\"" + sku + "\",\"quantity\":" + quantity + "}]}");
        return http.perform(key == null ? request : request.header("Idempotency-Key", key));
    }

    @Test
    void takesGoodsAndGivesThemBack() throws Exception {
        place("book", 4, null).andExpect(status().isCreated()).andExpect(jsonPath("$.status").value("NEW"));
        place("book", 2, null).andExpect(status().isConflict()).andExpect(jsonPath("$.error").exists());
        http.perform(post("/orders/1/cancel")).andExpect(jsonPath("$.status").value("CANCELLED"));
        http.perform(get("/stock/book")).andExpect(jsonPath("$.quantity").value(5));
        place("book", 0, null).andExpect(status().isBadRequest());
    }

    @Test
    void followsItsStatus() throws Exception {
        place("pen", 1, null);
        http.perform(post("/orders/1/ship")).andExpect(status().isConflict());
        http.perform(post("/orders/1/pay")).andExpect(status().isOk());
        http.perform(post("/orders/1/ship")).andExpect(jsonPath("$.history[2].status").value("SHIPPED"));
        http.perform(post("/orders/1/cancel")).andExpect(status().isConflict());
        http.perform(post("/orders/9/pay")).andExpect(status().isNotFound());
    }

    @Test
    void placesAKeyOnce() throws Exception {
        place("lamp", 1, "k").andExpect(status().isCreated());
        place("lamp", 1, "k").andExpect(status().isOk()).andExpect(jsonPath("$.id").value(1));
        place("lamp", 2, "k").andExpect(status().isUnprocessableEntity());
        http.perform(get("/stock/lamp")).andExpect(jsonPath("$.quantity").value(1));
    }

    @Test
    void listsPages() throws Exception {
        for (int i = 0; i < 3; i++) place("pen", 1, null);
        http.perform(get("/orders?size=2&page=1")).andExpect(jsonPath("$.items[0].id").value(3)).andExpect(jsonPath("$.pages").value(2));
        http.perform(get("/orders?size=51")).andExpect(status().isBadRequest());
        http.perform(get("/orders?status=GONE")).andExpect(status().isBadRequest());
    }
}

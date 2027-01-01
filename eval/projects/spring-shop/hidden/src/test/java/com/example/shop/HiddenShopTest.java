package com.example.shop;

import static org.hamcrest.Matchers.containsString;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.http.MediaType;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

@SpringBootTest
@AutoConfigureMockMvc
@DirtiesContext(classMode = DirtiesContext.ClassMode.BEFORE_EACH_TEST_METHOD)
class HiddenShopTest {
    @Autowired
    MockMvc http;

    /** One minute later with every look at it. */
    static class Ticking extends Clock {
        private int minutes;

        @Override
        public java.time.ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(java.time.ZoneId zone) {
            return this;
        }

        @Override
        public synchronized Instant instant() {
            return Instant.parse("2026-01-01T00:00:00Z").plusSeconds(60L * minutes++);
        }
    }

    @TestConfiguration
    static class Time {
        @Bean
        @Primary
        Clock ticking() {
            return new Ticking();
        }
    }

    private static String item(String sku, int quantity) {
        return "{\"sku\":\"" + sku + "\",\"quantity\":" + quantity + "}";
    }

    private ResultActions place(String key, String... items) throws Exception {
        var request = post("/orders").contentType(MediaType.APPLICATION_JSON).content("{\"items\":[" + String.join(",", items) + "]}");
        return http.perform(key == null ? request : request.header("Idempotency-Key", key));
    }

    private int placed(String... items) throws Exception {
        String body = place(null, items).andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        return new ObjectMapper().readTree(body).get("id").asInt();
    }

    private ResultActions act(int id, String action) throws Exception {
        return http.perform(post("/orders/" + id + "/" + action));
    }

    private void stock(String sku, int quantity) throws Exception {
        http.perform(get("/stock/" + sku)).andExpect(jsonPath("$.quantity").value(quantity));
    }

    private static <T> List<T> together(int times, Callable<T> what) throws Exception {
        ExecutorService pool = Executors.newFixedThreadPool(8);
        try {
            List<Future<T>> all = pool.invokeAll(IntStream.range(0, times).mapToObj(i -> what).toList());
            List<T> out = new java.util.ArrayList<>();
            for (Future<T> f : all) out.add(f.get());
            return out;
        } finally {
            pool.shutdown();
        }
    }

    @Test
    void hiddenTakesAllItemsOrNone() throws Exception {
        placed(item("pen", 10), item("book", 2));
        stock("pen", 90);
        stock("book", 3);
        place(null, item("pen", 5), item("lamp", 3)).andExpect(status().isConflict()).andExpect(jsonPath("$.error").value(containsString("lamp")));
        stock("pen", 90);
        place(null, item("book", 2), item("book", 2)).andExpect(status().isConflict()).andExpect(jsonPath("$.error").value(containsString("book")));
        stock("book", 3);
        place(null, item("sofa", 1)).andExpect(status().isConflict()).andExpect(jsonPath("$.error").value(containsString("sofa")));
    }

    @Test
    void hiddenWrongOrders() throws Exception {
        place(null).andExpect(status().isBadRequest()).andExpect(jsonPath("$.error").isNotEmpty());
        place(null, item("pen", 1), item("pen", 0)).andExpect(status().isBadRequest()).andExpect(jsonPath("$.error").isNotEmpty());
        place(null, item("pen", -3)).andExpect(status().isBadRequest());
        stock("pen", 100);
    }

    @Test
    void hiddenOrdersAtTheSameTime() throws Exception {
        List<Integer> answers = together(40, () -> place(null, item("book", 1)).andReturn().getResponse().getStatus());
        assertEquals(5, answers.stream().filter(s -> s == 201).count());
        assertEquals(35, answers.stream().filter(s -> s == 409).count());
        stock("book", 0);
    }

    @Test
    void hiddenAnOrderGoesItsWay() throws Exception {
        int id = placed(item("pen", 1));
        http.perform(get("/orders/" + id)).andExpect(jsonPath("$.status").value("NEW"));
        act(id, "ship").andExpect(status().isConflict()).andExpect(jsonPath("$.error").value(containsString("NEW")));
        act(id, "pay").andExpect(status().isOk()).andExpect(jsonPath("$.status").value("PAID")).andExpect(jsonPath("$.id").value(id));
        act(id, "pay").andExpect(status().isConflict()).andExpect(jsonPath("$.error").value(containsString("PAID")));
        act(id, "ship").andExpect(status().isOk()).andExpect(jsonPath("$.status").value("SHIPPED"));
        act(id, "cancel").andExpect(status().isConflict()).andExpect(jsonPath("$.error").value(containsString("SHIPPED")));
        stock("pen", 99);
    }

    @Test
    void hiddenACancelledOrderGivesItsGoodsBackOnce() throws Exception {
        int first = placed(item("lamp", 2));
        act(first, "cancel").andExpect(status().isOk()).andExpect(jsonPath("$.status").value("CANCELLED"));
        act(first, "cancel").andExpect(status().isConflict());
        stock("lamp", 2);
        int second = placed(item("lamp", 1), item("lamp", 1));
        act(second, "pay");
        act(second, "cancel").andExpect(status().isOk());
        stock("lamp", 2);
    }

    @Test
    void hiddenTheHistoryHasTimes() throws Exception {
        int id = placed(item("pen", 1));
        act(id, "pay");
        act(id, "pay");
        String body = act(id, "ship").andReturn().getResponse().getContentAsString();
        JsonNode history = new ObjectMapper().readTree(body).get("history");
        assertEquals(List.of("NEW", "PAID", "SHIPPED"), List.of(history.get(0).get("status").asText(), history.get(1).get("status").asText(), history.get(2).get("status").asText()));
        assertEquals(3, history.size());
        List<Instant> times = List.of(Instant.parse(history.get(0).get("at").asText()), Instant.parse(history.get(1).get("at").asText()), Instant.parse(history.get(2).get("at").asText()));
        assertEquals(times.stream().sorted().distinct().toList(), times);
        assertEquals(true, times.get(2).isBefore(Instant.parse("2026-01-02T00:00:00Z")), "from the Clock bean");
    }

    @Test
    void hiddenAKeyPlacesOneOrder() throws Exception {
        place("k1", item("book", 2)).andExpect(status().isCreated()).andExpect(jsonPath("$.id").value(1));
        act(1, "pay");
        place("k1", item("book", 2)).andExpect(status().isOk()).andExpect(jsonPath("$.id").value(1)).andExpect(jsonPath("$.status").value("PAID"));
        stock("book", 3);
        place("k1", item("book", 1)).andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.error").isNotEmpty());
        place("k2", item("book", 2)).andExpect(status().isCreated());
        stock("book", 1);
    }

    @Test
    void hiddenARefusedRequestLeavesItsKey() throws Exception {
        int all = placed(item("lamp", 2));
        place("k", item("lamp", 1)).andExpect(status().isConflict());
        act(all, "cancel");
        place("k", item("lamp", 1)).andExpect(status().isCreated());
    }

    @Test
    void hiddenAKeyAtTheSameTime() throws Exception {
        List<Integer> answers = together(20, () -> place("same", item("pen", 1)).andReturn().getResponse().getStatus());
        assertEquals(1, answers.stream().filter(s -> s == 201).count());
        assertEquals(19, answers.stream().filter(s -> s == 200).count());
        stock("pen", 99);
    }

    @Test
    void hiddenPages() throws Exception {
        http.perform(get("/orders")).andExpect(status().isOk()).andExpect(jsonPath("$.items").isEmpty()).andExpect(jsonPath("$.total").value(0));
        for (int i = 0; i < 25; i++) placed(item("pen", 1));
        act(7, "pay");
        act(3, "pay");
        http.perform(get("/orders")).andExpect(jsonPath("$.items.length()").value(20)).andExpect(jsonPath("$.items[0].id").value(1))
                .andExpect(jsonPath("$.page").value(0)).andExpect(jsonPath("$.pages").value(2)).andExpect(jsonPath("$.total").value(25));
        http.perform(get("/orders?page=2&size=10")).andExpect(jsonPath("$.items.length()").value(5)).andExpect(jsonPath("$.items[0].id").value(21)).andExpect(jsonPath("$.pages").value(3));
        http.perform(get("/orders?status=PAID")).andExpect(jsonPath("$.total").value(2)).andExpect(jsonPath("$.items[0].id").value(3)).andExpect(jsonPath("$.items[1].id").value(7));
        http.perform(get("/orders?page=9")).andExpect(status().isOk()).andExpect(jsonPath("$.items").isEmpty());
    }

    @Test
    void hiddenWrongParameters() throws Exception {
        for (String query : List.of("page=-1", "size=0", "size=51", "page=x", "status=LOST")) {
            http.perform(get("/orders?" + query)).andExpect(status().isBadRequest()).andExpect(jsonPath("$.error").isNotEmpty());
        }
        http.perform(get("/orders?size=50")).andExpect(status().isOk());
    }

    @Test
    void hiddenUnknownOrders() throws Exception {
        http.perform(get("/orders/77")).andExpect(status().isNotFound()).andExpect(jsonPath("$.error").isNotEmpty());
        for (String action : List.of("pay", "ship", "cancel")) act(77, action).andExpect(status().isNotFound()).andExpect(jsonPath("$.error").isNotEmpty());
    }
}

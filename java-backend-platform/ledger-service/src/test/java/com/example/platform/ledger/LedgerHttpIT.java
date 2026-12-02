package com.example.platform.ledger;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;

import java.util.UUID;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** The HTTP contract: status codes, headers, error shape. */
@SpringBootTest(properties = "spring.datasource.url=jdbc:postgresql://localhost:5432/platform_java_test?currentSchema=ledger")
@AutoConfigureMockMvc
class LedgerHttpIT {

    @Autowired MockMvc mvc;
    @Autowired LedgerService ledger;
    @Autowired JdbcTemplate jdbc;
    UUID a;
    UUID b;

    @BeforeEach
    void setUp() {
        jdbc.execute("truncate outbox, ledger_entries, transfers, accounts restart identity cascade");
        a = ledger.createAccount("a", "EUR", 10_000).id();
        b = ledger.createAccount("b", "EUR", 0).id();
    }

    private String body(long amount) {
        return "{\"fromAccount\":\"" + a + "\",\"toAccount\":\"" + b + "\",\"amountCents\":" + amount + ",\"currency\":\"EUR\"}";
    }

    @Test
    void transferLifecycle() throws Exception {
        mvc.perform(post("/transfers").header("Idempotency-Key", "http-key-1").contentType(MediaType.APPLICATION_JSON).content(body(2500)))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.status").value("COMPLETED"));
        mvc.perform(post("/transfers").header("Idempotency-Key", "http-key-1").contentType(MediaType.APPLICATION_JSON).content(body(2500)))
                .andExpect(status().isOk()).andExpect(header().string("Idempotent-Replayed", "true"));
        mvc.perform(post("/transfers").header("Idempotency-Key", "http-key-1").contentType(MediaType.APPLICATION_JSON).content(body(9999)))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.error.code").value("CONFLICT"));
        mvc.perform(post("/transfers").header("Idempotency-Key", "http-key-2").contentType(MediaType.APPLICATION_JSON).content(body(999_999)))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.reason").value("INSUFFICIENT_FUNDS"));
        mvc.perform(get("/accounts/" + a)).andExpect(jsonPath("$.balanceCents").value(7500));
    }

    @Test
    void badRequests() throws Exception {
        mvc.perform(post("/transfers").contentType(MediaType.APPLICATION_JSON).content(body(1)))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.error.message").value(org.hamcrest.Matchers.containsString("Idempotency-Key")));
        mvc.perform(post("/transfers").header("Idempotency-Key", "http-key-3").contentType(MediaType.APPLICATION_JSON).content("{\"fromAccount\":\"" + a + "\"}"))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.error.code").value("VALIDATION"));
        mvc.perform(get("/accounts/not-a-uuid")).andExpect(status().isBadRequest());
        mvc.perform(get("/accounts/" + UUID.randomUUID())).andExpect(status().isNotFound());
    }

    @Test
    void requestIdIsEchoed() throws Exception {
        mvc.perform(get("/accounts/" + a).header("x-request-id", "req-42")).andExpect(header().string("x-request-id", "req-42"));
    }
}

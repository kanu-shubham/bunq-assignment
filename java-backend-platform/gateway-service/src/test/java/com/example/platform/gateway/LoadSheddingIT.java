package com.example.platform.gateway;

import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.assertj.core.api.Assertions.assertThat;

/** With max-in-flight=3, the 4th concurrent request and beyond get an immediate 503. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = "gateway.max-in-flight=3")
class LoadSheddingIT {

    static final FakeLedger ledger;

    static {
        try {
            ledger = new FakeLedger();
        } catch (IOException e) {
            throw new ExceptionInInitializerError(e);
        }
    }

    @DynamicPropertySource
    static void props(DynamicPropertyRegistry r) {
        r.add("gateway.ledger-url", ledger::url);
    }

    @AfterAll
    static void stop() {
        ledger.close();
    }

    @LocalServerPort int port;

    @Test
    void excessConcurrentRequestsAreShed() throws Exception {
        ledger.behaviour = ex -> { FakeLedger.sleep(300); return new FakeLedger.Reply(200, "{}"); };
        HttpClient http = HttpClient.newHttpClient();
        List<Callable<Integer>> calls = new ArrayList<>();
        for (int i = 0; i < 10; i++) {
            calls.add(() -> http.send(HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/v1/accounts/x"))
                    .header("x-api-key", UUID.randomUUID().toString()).build(), HttpResponse.BodyHandlers.ofString()).statusCode());
        }
        List<Integer> codes = new ArrayList<>();
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            for (Future<Integer> f : exec.invokeAll(calls)) codes.add(f.get());
        }
        assertThat(codes.stream().filter(c -> c == 200).count()).isEqualTo(3);
        assertThat(codes.stream().filter(c -> c == 503).count()).isEqualTo(7);
    }
}

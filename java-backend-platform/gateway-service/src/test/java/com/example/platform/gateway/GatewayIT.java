package com.example.platform.gateway;

import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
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
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.assertj.core.api.Assertions.assertThat;

/** The real gateway (real Redis) in front of a fake ledger that misbehaves on command. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "platform.request-budget-ms=1000", "gateway.ledger-timeout-ms=300",
        "gateway.rate-limit-capacity=5", "gateway.rate-limit-refill-per-sec=1", "gateway.max-in-flight=100"})
class GatewayIT {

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
    @Autowired LedgerClient ledgerClient;
    final HttpClient http = HttpClient.newHttpClient();

    @BeforeEach
    void reset() {
        ledgerClient.breaker().reset();
        ledger.hits.set(0);
    }

    HttpResponse<String> send(String method, String path, String body, String... headers) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create("http://localhost:" + port + path))
                .header("content-type", "application/json")
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
        boolean hasKey = false;
        for (int i = 0; i < headers.length; i += 2) {
            b.header(headers[i], headers[i + 1]);
            hasKey |= headers[i].equals("x-api-key");
        }
        if (!hasKey) b.header("x-api-key", UUID.randomUUID().toString()); // fresh rate-limit bucket per request
        return http.send(b.build(), HttpResponse.BodyHandlers.ofString());
    }

    HttpResponse<String> get(String path, String... headers) throws Exception {
        return send("GET", path, null, headers);
    }

    @Test
    void proxiesAndPropagatesRequestIdAndDeadline() throws Exception {
        ledger.behaviour = ex -> new FakeLedger.Reply(200, "{\"rid\":\"" + ex.getRequestHeaders().getFirst("x-request-id")
                + "\",\"deadline\":" + ex.getRequestHeaders().getFirst("x-request-deadline") + "}");
        var res = get("/v1/accounts/abc", "x-request-id", "req-42");
        assertThat(res.statusCode()).isEqualTo(200);
        assertThat(res.headers().firstValue("x-request-id")).hasValue("req-42");
        assertThat(res.body()).contains("\"rid\":\"req-42\"");
        long deadline = Long.parseLong(res.body().replaceAll(".*\"deadline\":(\\d+).*", "$1"));
        assertThat(deadline).isGreaterThan(System.currentTimeMillis());
    }

    @Test
    void ledger4xxPassesThroughWithoutRetriesOrOpeningTheCircuit() throws Exception {
        ledger.behaviour = ex -> new FakeLedger.Reply(404, "{\"error\":{\"code\":\"NOT_FOUND\"}}");
        for (int i = 0; i < 30; i++) assertThat(get("/v1/accounts/x").statusCode()).isEqualTo(404);
        assertThat(ledger.hits).hasValue(30);
    }

    @Test
    void failingLedgerOpensTheCircuitSoTheGatewayFailsFast() throws Exception {
        ledger.behaviour = ex -> new FakeLedger.Reply(500, "{}");
        List<Integer> codes = new ArrayList<>();
        for (int i = 0; i < 30; i++) codes.add(get("/v1/accounts/x").statusCode());
        assertThat(codes.getFirst()).as("upstream 500 after retries → 502 Bad Gateway").isEqualTo(502);
        assertThat(codes.getLast()).as("then the open circuit → 503").isEqualTo(503);
        assertThat(ledger.hits.get()).as("ledger calls for 30 requests").isLessThanOrEqualTo(12);
        long start = System.nanoTime();
        get("/v1/accounts/x");
        assertThat((System.nanoTime() - start) / 1_000_000).as("open circuit answers fast").isLessThan(50);
    }

    @Test
    void hangingLedgerIsCutOffWithin504AndTheBudget() throws Exception {
        ledger.behaviour = ex -> { FakeLedger.sleep(3000); return new FakeLedger.Reply(200, "{}"); };
        long start = System.nanoTime();
        var res = get("/v1/accounts/x");
        long ms = (System.nanoTime() - start) / 1_000_000;
        assertThat(res.statusCode()).isEqualTo(504);
        assertThat(ms).as("retries stay inside the 1000 ms budget").isLessThan(1500);
    }

    @Test
    void transferPostIsRetriedSafelyBecauseItHasAnIdempotencyKey() throws Exception {
        List<String> keys = Collections.synchronizedList(new ArrayList<>());
        ledger.behaviour = ex -> {
            keys.add(ex.getRequestHeaders().getFirst("Idempotency-Key"));
            return keys.size() == 1 ? new FakeLedger.Reply(503, "{}")
                    : new FakeLedger.Reply(201, "{\"id\":\"t1\",\"fromAccount\":\"a\",\"toAccount\":\"b\",\"status\":\"COMPLETED\"}");
        };
        var res = send("POST", "/v1/transfers", "{}", "Idempotency-Key", "key-retry-1");
        assertThat(res.statusCode()).isEqualTo(201);
        assertThat(keys).containsExactly("key-retry-1", "key-retry-1");
    }

    @Test
    void accountPostIsNeverRetried() throws Exception {
        ledger.behaviour = ex -> new FakeLedger.Reply(503, "{}");
        assertThat(send("POST", "/v1/accounts", "{}").statusCode()).isEqualTo(503);
        assertThat(ledger.hits).hasValue(1);
    }

    @Test
    void rateLimitingReturns429WithRetryAfter() throws Exception {
        ledger.behaviour = ex -> new FakeLedger.Reply(200, "{}");
        String key = "client-" + UUID.randomUUID();
        List<Integer> codes = new ArrayList<>();
        HttpResponse<String> last = null;
        for (int i = 0; i < 6; i++) {
            last = get("/v1/accounts/x", "x-api-key", key);
            codes.add(last.statusCode());
        }
        assertThat(codes).containsExactly(200, 200, 200, 200, 200, 429);
        assertThat(last.headers().firstValue("retry-after")).isPresent();
    }

    @Test
    void overviewCallsInParallelCachesAndCoalesces() throws Exception {
        List<Long> callStarts = Collections.synchronizedList(new ArrayList<>());
        ledger.behaviour = ex -> {
            callStarts.add(System.nanoTime());
            FakeLedger.sleep(100);
            return ex.getRequestURI().toString().contains("/entries")
                    ? new FakeLedger.Reply(200, "{\"items\":[{\"id\":1}]}") : new FakeLedger.Reply(200, "{\"id\":\"acc\"}");
        };
        String id = UUID.randomUUID().toString();
        List<Callable<HttpResponse<String>>> calls = new ArrayList<>();
        for (int i = 0; i < 20; i++) calls.add(() -> get("/v1/accounts/" + id + "/overview"));
        List<HttpResponse<String>> results = new ArrayList<>();
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            for (Future<HttpResponse<String>> f : exec.invokeAll(calls)) results.add(f.get());
        }
        assertThat(results).allSatisfy(r -> {
            assertThat(r.statusCode()).isEqualTo(200);
            assertThat(r.body()).contains("\"account\":{\"id\":\"acc\"}").contains("\"recentEntries\"");
        });
        assertThat(ledger.hits).as("20 concurrent requests → 1 account call + 1 entries call").hasValue(2);
        // Prove parallelism by WHEN the calls started, not by total wall-clock time (which
        // includes test overhead and made an earlier version of this test flaky).
        // Sequential calls would start >= 100 ms apart.
        long gapMs = Math.abs(callStarts.get(1) - callStarts.get(0)) / 1_000_000;
        assertThat(gapMs).as("account and entries calls started together").isLessThan(50);
        get("/v1/accounts/" + id + "/overview");
        assertThat(ledger.hits).as("served from Redis").hasValue(2);
    }

    @Test
    void healthIsNeverRateLimited() throws Exception {
        for (int i = 0; i < 10; i++) assertThat(get("/actuator/health/liveness", "x-api-key", "same").statusCode()).isEqualTo(200);
    }
}

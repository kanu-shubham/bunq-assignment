package com.example.platform.gateway;

import com.example.platform.common.context.RequestContext;
import com.example.platform.spring.ApiException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/** The public API. Validation of business rules stays in the ledger; the gateway forwards. */
@RestController
public class GatewayController {

    private final LedgerClient ledger;
    private final CacheAside cache;
    private final ObjectMapper json;
    private final ExecutorService fanOut = Executors.newVirtualThreadPerTaskExecutor();

    public GatewayController(LedgerClient ledger, CacheAside cache, ObjectMapper json) {
        this.ledger = ledger;
        this.cache = cache;
        this.json = json;
    }

    private static ResponseEntity<String> forward(LedgerClient.Response r) {
        var b = ResponseEntity.status(r.status()).contentType(MediaType.APPLICATION_JSON);
        if (r.replayedHeader() != null) b.header("Idempotent-Replayed", r.replayedHeader());
        return b.body(r.body());
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }

    @PostMapping("/v1/accounts")
    public ResponseEntity<String> createAccount(@RequestBody String body) throws Exception {
        // No idempotency key → not idempotent → never retried (a retry could create two accounts).
        return forward(ledger.call("POST", "/accounts", body, Map.of(), false));
    }

    @GetMapping("/v1/accounts/{id}")
    public ResponseEntity<String> account(@PathVariable String id) throws Exception {
        return forward(ledger.get("/accounts/" + enc(id)));
    }

    @PostMapping("/v1/transfers")
    public ResponseEntity<String> transfer(@RequestHeader(value = "Idempotency-Key", required = false) String key,
                                           @RequestBody String body) throws Exception {
        if (key == null) throw ApiException.badRequest("Idempotency-Key header is required");
        // The idempotency key makes this POST SAFE to retry: if the first attempt actually
        // succeeded, the ledger returns the stored result instead of moving money again.
        LedgerClient.Response r = ledger.call("POST", "/transfers", body, Map.of("Idempotency-Key", key), true);
        if (r.status() < 300 || r.status() == 422) {
            JsonNode t = json.readTree(r.body());
            cache.invalidate("overview:" + t.path("fromAccount").asText());
            cache.invalidate("overview:" + t.path("toAccount").asText());
        }
        return forward(r);
    }

    @GetMapping("/v1/transfers/{id}")
    public ResponseEntity<String> getTransfer(@PathVariable String id) throws Exception {
        return forward(ledger.get("/transfers/" + enc(id)));
    }

    /**
     * Composition + caching: two ledger calls IN PARALLEL on virtual threads (latency =
     * the slower call, not the sum), cached briefly; concurrent misses are coalesced.
     * RequestContext.wrap carries the request id and deadline to the other threads:
     * a ThreadLocal does not cross threads by itself.
     */
    @GetMapping("/v1/accounts/{id}/overview")
    public ResponseEntity<String> overview(@PathVariable String id) throws Exception {
        String key = "overview:" + id;
        String cached = cache.get(key, () -> {
            try {
                Future<LedgerClient.Response> account = fanOut.submit(RequestContext.wrap(() -> ledger.get("/accounts/" + enc(id))));
                Future<LedgerClient.Response> entries = fanOut.submit(RequestContext.wrap(() -> ledger.get("/accounts/" + enc(id) + "/entries?limit=5")));
                LedgerClient.Response a = account.get();
                LedgerClient.Response e = entries.get();
                ObjectNode out = json.createObjectNode();
                out.put("status", a.status());
                if (a.status() == 200) {
                    ObjectNode body = out.putObject("body");
                    body.set("account", json.readTree(a.body()));
                    body.set("recentEntries", json.readTree(e.body()).path("items"));
                } else {
                    out.set("body", json.readTree(a.body()));
                }
                return json.writeValueAsString(out);
            } catch (ExecutionException ex) {
                throw ex.getCause() instanceof RuntimeException re ? re : new IllegalStateException(ex.getCause());
            } catch (Exception ex) {
                throw ex instanceof RuntimeException re ? re : new IllegalStateException(ex);
            }
        });
        JsonNode node = json.readTree(cached);
        return ResponseEntity.status(node.path("status").asInt()).contentType(MediaType.APPLICATION_JSON)
                .body(json.writeValueAsString(node.path("body")));
    }
}

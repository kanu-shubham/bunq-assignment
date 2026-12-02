package com.example.platform.gateway;

import com.example.platform.common.context.RequestContext;
import com.example.platform.common.resilience.CircuitBreaker;
import com.example.platform.common.resilience.Retry;
import com.example.platform.common.resilience.TimeoutException;
import com.example.platform.spring.UpstreamException;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.util.Map;

/**
 * Resilient service-to-service client. Every call goes:
 *   circuit breaker → retry (only when safe) → one HTTP attempt with a timeout capped by
 *   the request's remaining budget,
 * and propagates x-request-id and x-request-deadline.
 *
 * <p>The JDK HttpClient blocks the calling thread while waiting. On a VIRTUAL thread that
 * costs almost nothing: the JVM parks it and frees the carrier thread. That is why plain
 * blocking code scales here without reactive programming.
 */
@Component
public class LedgerClient {

    public record Response(int status, String body, String replayedHeader) {
    }

    private final HttpClient http = HttpClient.newBuilder()
            .version(HttpClient.Version.HTTP_1_1)
            .connectTimeout(Duration.ofMillis(500))
            .build();
    private final String baseUrl;
    private final long timeoutMs;
    private final CircuitBreaker breaker;

    @Autowired // two constructors: tell Spring which one to use (the other is for tests)
    public LedgerClient(GatewayProperties props) {
        this(props.ledgerUrl(), props.ledgerTimeoutMs(),
                // a 4xx is the caller's fault, not a sign the ledger is unhealthy
                CircuitBreaker.withDefaults("ledger", e -> !(e instanceof ClientError)));
    }

    public LedgerClient(String baseUrl, long timeoutMs, CircuitBreaker breaker) {
        this.baseUrl = baseUrl;
        this.timeoutMs = timeoutMs;
        this.breaker = breaker;
    }

    public CircuitBreaker breaker() {
        return breaker;
    }

    /** Marker so 4xx answers never count as breaker failures (they are returned, not thrown). */
    private static final class ClientError extends RuntimeException {
    }

    static boolean retryable(Throwable e) {
        if (e instanceof CircuitBreaker.OpenException) return false; // an open circuit should fail fast, not retry
        if (e instanceof UpstreamException u) return u.status() >= 500 || u.status() == 429;
        return e instanceof IOException; // connection refused/reset, timeouts
    }

    public Response get(String path) throws Exception {
        return call("GET", path, null, Map.of(), true);
    }

    /**
     * @param idempotent true only if repeating the request is harmless: GET, or a POST that
     *                   carries an Idempotency-Key. Otherwise it is tried exactly once.
     */
    public Response call(String method, String path, String jsonBody, Map<String, String> headers, boolean idempotent) throws Exception {
        Retry.Policy policy = Retry.Policy.of(idempotent ? 3 : 1, 50, 500, LedgerClient::retryable);
        try {
            return Retry.call(policy, () -> breaker.call(() -> once(method, path, jsonBody, headers)));
        } catch (HttpTimeoutException e) {
            throw new TimeoutException(Math.min(timeoutMs, RequestContext.remainingMillis()));
        } catch (IOException e) {
            throw UpstreamException.unreachable("ledger", e);
        }
    }

    private Response once(String method, String path, String jsonBody, Map<String, String> headers) throws Exception {
        long remaining = RequestContext.remainingMillis();
        if (remaining <= 0) throw new TimeoutException(0);
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofMillis(Math.min(timeoutMs, remaining)))
                .header("content-type", "application/json")
                .method(method, jsonBody == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(jsonBody));
        RequestContext ctx = RequestContext.current();
        if (ctx != null) {
            b.header("x-request-id", ctx.requestId());
            if (ctx.deadlineEpochMs() != RequestContext.NO_DEADLINE) b.header("x-request-deadline", String.valueOf(ctx.deadlineEpochMs()));
        }
        headers.forEach(b::header);
        HttpResponse<String> res = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
        if (res.statusCode() >= 500 || res.statusCode() == 429) {
            long retryAfter = res.headers().firstValueAsLong("retry-after").orElse(0) * 1000;
            throw new UpstreamException("ledger", res.statusCode(), retryAfter);
        }
        return new Response(res.statusCode(), res.body(), res.headers().firstValue("idempotent-replayed").orElse(null));
    }
}

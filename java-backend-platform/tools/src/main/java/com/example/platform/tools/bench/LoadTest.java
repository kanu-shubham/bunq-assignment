package com.example.platform.tools.bench;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Closed-loop load generator: C virtual users each send a request, wait for the answer,
 * send the next, for D seconds. Reports throughput and latency percentiles per endpoint.
 * (For serious tests use k6, Gatling or wrk; this shows how they work.)
 *
 * Run (system up via ./run-all.sh):
 *   java -cp tools/target/tools.jar com.example.platform.tools.bench.LoadTest [concurrency=50] [seconds=15] [url]
 */
public class LoadTest {

    static final HttpClient HTTP = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();
    static final Pattern ID = Pattern.compile("\"id\":\"([^\"]+)\"");

    public static void main(String[] args) throws Exception {
        int concurrency = args.length > 0 ? Integer.parseInt(args[0]) : 50;
        int seconds = args.length > 1 ? Integer.parseInt(args[1]) : 15;
        String base = args.length > 2 ? args[2] : "http://localhost:8080";
        String apiKey = "bench-" + System.currentTimeMillis();

        List<String> accounts = new ArrayList<>();
        for (int i = 0; i < 200; i++) {
            String body = send(base, apiKey, "POST", "/v1/accounts", "{\"owner\":\"bench-" + i + "\",\"currency\":\"EUR\",\"initialBalanceCents\":1000000}", null).body();
            Matcher m = ID.matcher(body);
            if (!m.find()) throw new IllegalStateException("account creation failed: " + body);
            accounts.add(m.group(1));
        }

        String[] names = {"GET  overview (cached)", "GET  account", "POST transfer"};
        Map<String, List<Double>> latencies = new ConcurrentHashMap<>();
        for (String n : names) latencies.put(n, Collections.synchronizedList(new ArrayList<>()));
        Map<Integer, AtomicInteger> statuses = new ConcurrentHashMap<>();
        long end = System.currentTimeMillis() + seconds * 1000L;

        System.out.printf("Load: %d concurrent users for %d s against %s%n%n", concurrency, seconds, base);
        try (var users = Executors.newVirtualThreadPerTaskExecutor()) {
            for (int u = 0; u < concurrency; u++) {
                users.submit(() -> {
                    ThreadLocalRandom r = ThreadLocalRandom.current();
                    while (System.currentTimeMillis() < end) {
                        int pick = r.nextInt(100);
                        String a = accounts.get(r.nextInt(accounts.size()));
                        long t0 = System.nanoTime();
                        int status;
                        String name;
                        try {
                            if (pick < 50) {
                                name = names[0];
                                status = send(base, apiKey, "GET", "/v1/accounts/" + a + "/overview", null, null).statusCode();
                            } else if (pick < 75) {
                                name = names[1];
                                status = send(base, apiKey, "GET", "/v1/accounts/" + a, null, null).statusCode();
                            } else {
                                name = names[2];
                                String b;
                                do b = accounts.get(r.nextInt(accounts.size())); while (b.equals(a));
                                status = send(base, apiKey, "POST", "/v1/transfers", "{\"fromAccount\":\"" + a + "\",\"toAccount\":\"" + b
                                        + "\",\"amountCents\":" + (1 + r.nextInt(500)) + ",\"currency\":\"EUR\"}", UUID.randomUUID().toString()).statusCode();
                            }
                        } catch (Exception e) {
                            name = names[0];
                            status = -1;
                        }
                        latencies.get(name).add((System.nanoTime() - t0) / 1e6);
                        statuses.computeIfAbsent(status, k -> new AtomicInteger()).incrementAndGet();
                    }
                    return null;
                });
            }
        }

        long total = 0;
        System.out.println("endpoint                 requests      p50       p95       p99       max");
        for (String n : names) {
            List<Double> xs = new ArrayList<>(latencies.get(n));
            Collections.sort(xs);
            total += xs.size();
            System.out.printf("%-24s %8d %7.1f ms %7.1f ms %7.1f ms %6.0f ms%n", n, xs.size(),
                    p(xs, .5), p(xs, .95), p(xs, .99), xs.isEmpty() ? 0 : xs.getLast());
        }
        Map<Integer, Integer> codes = new TreeMap<>();
        statuses.forEach((k, v) -> codes.put(k, v.get()));
        System.out.printf("%nThroughput: %,d requests/s%nStatus codes: %s%n", total / seconds, codes);
    }

    static double p(List<Double> sorted, double q) {
        return sorted.isEmpty() ? 0 : sorted.get(Math.min(sorted.size() - 1, (int) (sorted.size() * q)));
    }

    static HttpResponse<String> send(String base, String apiKey, String method, String path, String body, String idemKey) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + path)).header("content-type", "application/json").header("x-api-key", apiKey)
                .method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
        if (idemKey != null) b.header("Idempotency-Key", idemKey);
        return HTTP.send(b.build(), HttpResponse.BodyHandlers.ofString());
    }
}

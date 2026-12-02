package com.example.platform.common.resilience;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.function.Supplier;

/**
 * SINGLEFLIGHT (request coalescing): when many threads ask for the same key at the same
 * time, run the expensive call ONCE and give everyone that result.
 *
 * <p>Classic use: a hot cache entry expires and every request misses together (a cache
 * stampede), all hitting the database. With singleflight the database sees one query
 * per key per instance.
 *
 * <p>{@code putIfAbsent} on a ConcurrentHashMap is atomic: exactly one thread wins and runs
 * the loader; the others get the winner's future and wait on it.
 */
public class SingleFlight<V> {

    private final ConcurrentHashMap<String, CompletableFuture<V>> inFlight = new ConcurrentHashMap<>();

    public int size() {
        return inFlight.size();
    }

    public V get(String key, Supplier<V> loader) {
        CompletableFuture<V> mine = new CompletableFuture<>();
        CompletableFuture<V> existing = inFlight.putIfAbsent(key, mine);
        if (existing != null) return join(existing);
        try {
            mine.complete(loader.get());
        } catch (RuntimeException e) {
            mine.completeExceptionally(e);
        } finally {
            inFlight.remove(key, mine);
        }
        return join(mine);
    }

    private static <V> V join(CompletableFuture<V> f) {
        try {
            return f.get();
        } catch (ExecutionException e) {
            throw e.getCause() instanceof RuntimeException re ? re : new RuntimeException(e.getCause());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new RuntimeException(e);
        }
    }
}

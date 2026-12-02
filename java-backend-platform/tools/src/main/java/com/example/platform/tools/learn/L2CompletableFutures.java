package com.example.platform.tools.learn;

import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.stream.IntStream;

/**
 * COMPOSING CONCURRENT CALLS: 20 "API calls" of 100 ms, call 13 fails.
 * Run: java -cp tools/target/tools.jar com.example.platform.tools.learn.L2CompletableFutures
 */
public class L2CompletableFutures {

    static final ExecutorService IO = Executors.newVirtualThreadPerTaskExecutor();

    static int call(int i) {
        try {
            Thread.sleep(100);
        } catch (InterruptedException e) {
            throw new RuntimeException(e);
        }
        if (i == 13) throw new IllegalStateException("call 13 failed");
        return i;
    }

    static void time(String label, Runnable r) {
        long t0 = System.nanoTime();
        String outcome = "ok";
        try {
            r.run();
        } catch (Exception e) {
            Throwable cause = e.getCause() != null ? e.getCause() : e;
            outcome = "threw: " + (cause.getMessage() != null ? cause.getMessage() : cause.getClass().getSimpleName());
        }
        System.out.printf("%-48s %5d ms  %s%n", label, (System.nanoTime() - t0) / 1_000_000, outcome);
    }

    public static void main(String[] args) {
        List<Integer> ids = IntStream.range(0, 20).boxed().toList();

        time("1. one after another", () -> ids.forEach(i -> { try { call(i); } catch (RuntimeException ignored) { } }));

        time("2. all at once, allOf().join()", () -> {
            var fs = ids.stream().map(i -> CompletableFuture.supplyAsync(() -> call(i), IO)).toArray(CompletableFuture[]::new);
            CompletableFuture.allOf(fs).join(); // fails as a whole if any failed
        });

        time("3. all at once, handle each failure", () -> {
            var fs = ids.stream().map(i -> CompletableFuture.supplyAsync(() -> call(i), IO).exceptionally(e -> -1)).toList();
            long failed = fs.stream().map(CompletableFuture::join).filter(v -> v == -1).count();
            if (failed != 1) throw new IllegalStateException("expected one failure");
        });

        time("4. at most 5 at a time (Semaphore)", () -> {
            Semaphore limit = new Semaphore(5);
            var fs = ids.stream().map(i -> CompletableFuture.supplyAsync(() -> {
                limit.acquireUninterruptibly();
                try {
                    return call(i);
                } catch (RuntimeException e) {
                    return -1;
                } finally {
                    limit.release();
                }
            }, IO)).toList();
            fs.forEach(CompletableFuture::join);
        });

        time("5. with a 50 ms timeout per call", () ->
                CompletableFuture.supplyAsync(() -> call(1), IO).orTimeout(50, TimeUnit.MILLISECONDS).join());

        System.out.println("""

                1 is the most common performance bug: independent calls made one by one.
                2 is fastest, but one failure fails everything, and 20,000 calls would all fire at once.
                3 keeps going and reports each failure: right for "notify everyone".
                4 bounds concurrency: the right default for big batches against a real service.
                5 never wait forever: every remote call needs a timeout.""");
        IO.close();
    }
}

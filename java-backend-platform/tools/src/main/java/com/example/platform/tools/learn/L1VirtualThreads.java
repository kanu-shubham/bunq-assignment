package com.example.platform.tools.learn;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * VIRTUAL THREADS (Java 21): when they help, and when they don't.
 *
 * <p>A platform thread is an OS thread (~1 MB stack, expensive to create, a few thousand
 * at most). A virtual thread is managed by the JVM: when it blocks on I/O or sleep, the JVM
 * parks it and runs another on the same OS ("carrier") thread. Millions are fine.
 *
 * <p>Run: java -cp tools/target/tools.jar com.example.platform.tools.learn.L1VirtualThreads
 */
public class L1VirtualThreads {

    static long run(ExecutorService exec, int tasks, Runnable work) throws Exception {
        long t0 = System.nanoTime();
        try (exec) {
            List<Future<?>> fs = new ArrayList<>();
            for (int i = 0; i < tasks; i++) fs.add(exec.submit(work));
            for (Future<?> f : fs) f.get();
        }
        return (System.nanoTime() - t0) / 1_000_000;
    }

    static void blockingIo() {
        try {
            Thread.sleep(100); // stands in for a database or HTTP call
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    static volatile long sink;

    static void cpuWork() {
        long x = 0;
        for (int i = 0; i < 20_000_000; i++) x += i * 31L ^ (x >>> 3);
        sink = x;
    }

    public static void main(String[] args) throws Exception {
        int cores = Runtime.getRuntime().availableProcessors();
        System.out.println("10,000 tasks that each BLOCK for 100 ms (like a DB or HTTP call):");
        System.out.printf("  pool of 200 platform threads   %6d ms%n", run(Executors.newFixedThreadPool(200), 10_000, L1VirtualThreads::blockingIo));
        System.out.printf("  one virtual thread per task    %6d ms%n", run(Executors.newVirtualThreadPerTaskExecutor(), 10_000, L1VirtualThreads::blockingIo));

        System.out.println("\n" + cores * 4 + " CPU-heavy tasks (no blocking):");
        System.out.printf("  pool of %d platform threads      %6d ms%n", cores, run(Executors.newFixedThreadPool(cores), cores * 4, L1VirtualThreads::cpuWork));
        System.out.printf("  one virtual thread per task    %6d ms%n", run(Executors.newVirtualThreadPerTaskExecutor(), cores * 4, L1VirtualThreads::cpuWork));

        System.out.println("""

                Blocking work: 200 threads can only wait on 200 calls at once (10,000 / 200 x 100 ms = 5 s).
                Virtual threads wait on all 10,000 at once. That is why the services set
                spring.threads.virtual.enabled=true: simple blocking code, reactive-level concurrency.
                CPU work: no difference. There are only so many cores; virtual threads don't add any.
                Caveats: in Java 21 a virtual thread blocking INSIDE a synchronized block pins its carrier
                thread (fixed in Java 24); and unlimited threads still need limits on what they share
                (DB pool, downstream rate): see Bulkhead and the gateway's load shedding.""");
    }
}

package com.example.platform.tools.jobs;

import java.io.BufferedReader;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.RandomAccessFile;
import java.nio.channels.Channels;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * CPU-BOUND PARALLELISM: total volume per account over 1M rows, split across cores.
 *
 * <p>The file is cut into N byte ranges, each moved to the next newline so no line is
 * split. Each range is aggregated on its own thread; the main thread merges (map-reduce).
 *
 * <p>Note the executor: a FIXED pool of platform threads sized to the cores. Virtual
 * threads make BLOCKING work cheap; they do not make CPU work faster. For CPU work you
 * want exactly as many busy threads as cores (more just adds switching).
 *
 * <p>Run: java -cp tools/target/tools.jar com.example.platform.tools.jobs.AggregateParallel [file] [threads]
 */
public class AggregateParallel {

    /** [count, totalAbsCents] per account. */
    static Map<String, long[]> aggregateRange(Path file, long start, long end) throws IOException {
        Map<String, long[]> totals = new HashMap<>();
        try (FileChannel ch = FileChannel.open(file, StandardOpenOption.READ)) {
            ch.position(start);
            InputStream limited = new LimitedInputStream(Channels.newInputStream(ch), end - start);
            try (BufferedReader in = new BufferedReader(new InputStreamReader(limited, StandardCharsets.UTF_8), 1 << 16)) {
                String line;
                while ((line = in.readLine()) != null) {
                    Csv.Row row;
                    try {
                        row = Csv.parse(line);
                    } catch (IllegalArgumentException bad) {
                        continue;
                    }
                    if (row == null) continue;
                    long[] t = totals.computeIfAbsent(row.accountId(), k -> new long[2]);
                    t[0]++;
                    t[1] += Math.abs(row.amountCents());
                }
            }
        }
        return totals;
    }

    /** Byte offsets splitting the file into n parts, each starting at a line start. */
    static long[] splitPoints(Path file, int n) throws IOException {
        try (RandomAccessFile raf = new RandomAccessFile(file.toFile(), "r")) {
            long size = raf.length();
            long[] points = new long[n + 1];
            for (int i = 1; i < n; i++) {
                raf.seek(size * i / n);
                raf.readLine(); // skip to the end of the current line
                points[i] = Math.min(size, raf.getFilePointer());
            }
            points[n] = size;
            return points;
        }
    }

    public static Map<String, long[]> aggregate(Path file, int threads) throws Exception {
        long[] points = splitPoints(file, threads);
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        try {
            List<Future<Map<String, long[]>>> parts = new ArrayList<>();
            for (int i = 0; i < threads; i++) {
                long s = points[i];
                long e = points[i + 1];
                parts.add(pool.submit(() -> aggregateRange(file, s, e)));
            }
            Map<String, long[]> merged = new HashMap<>();
            for (Future<Map<String, long[]>> part : parts) {
                part.get().forEach((k, v) -> merged.merge(k, v, (a, b) -> new long[]{a[0] + b[0], a[1] + b[1]}));
            }
            return merged;
        } finally {
            pool.shutdown();
        }
    }

    public static void main(String[] args) throws Exception {
        Path file = Path.of(args.length > 0 ? args[0] : "data/transactions.csv");
        int max = args.length > 1 ? Integer.parseInt(args[1]) : Runtime.getRuntime().availableProcessors();
        aggregate(file, max); // warm up the JIT so the timings compare compiled code
        for (int n : max == 1 ? new int[]{1} : new int[]{1, max}) {
            long t0 = System.nanoTime();
            Map<String, long[]> result = aggregate(file, n);
            long ms = (System.nanoTime() - t0) / 1_000_000;
            long rows = result.values().stream().mapToLong(v -> v[0]).sum();
            System.out.printf("%d thread(s): %,d rows, %,d accounts in %d ms%n", n, rows, result.size(), ms);
            if (n == max) {
                System.out.print("Busiest accounts: ");
                result.entrySet().stream().sorted((a, b) -> Long.compare(b.getValue()[0], a.getValue()[0])).limit(3)
                        .forEach(e -> System.out.printf("%s (%,d tx)  ", e.getKey(), e.getValue()[0]));
                System.out.println();
            }
        }
    }

    /** Stops reading after a fixed number of bytes: the end of this worker's range. */
    static final class LimitedInputStream extends FilterInputStream {
        private long left;

        LimitedInputStream(InputStream in, long limit) {
            super(in);
            this.left = limit;
        }

        @Override
        public int read() throws IOException {
            if (left <= 0) return -1;
            int b = super.read();
            if (b >= 0) left--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (left <= 0) return -1;
            int n = super.read(b, off, (int) Math.min(len, left));
            if (n > 0) left -= n;
            return n;
        }
    }
}

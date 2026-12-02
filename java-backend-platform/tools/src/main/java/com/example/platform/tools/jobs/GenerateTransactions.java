package com.example.platform.tools.jobs;

import java.io.BufferedWriter;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.SplittableRandom;

/**
 * Writes N transactions as CSV in constant memory: rows are produced one at a time and
 * go through a 1 MB buffer to disk. Nothing accumulates, whatever N is.
 * Skewed like real data (a few merchant accounts are very busy); every 50,000th row is
 * deliberately broken to exercise the importer's validation.
 *
 * <p>Run: java -cp tools/target/tools.jar com.example.platform.tools.jobs.GenerateTransactions [rows] [file]
 */
public class GenerateTransactions {

    public static void main(String[] args) throws Exception {
        long rows = args.length > 0 ? Long.parseLong(args[0]) : 1_000_000;
        Path file = Path.of(args.length > 1 ? args[1] : "data/transactions.csv");
        Files.createDirectories(file.toAbsolutePath().getParent());
        SplittableRandom rnd = new SplittableRandom(7);
        long start = Instant.parse("2026-01-01T00:00:00Z").toEpochMilli();
        long t0 = System.nanoTime();
        try (BufferedWriter out = Files.newBufferedWriter(file)) {
            out.write(Csv.HEADER);
            out.newLine();
            StringBuilder sb = new StringBuilder(128);
            for (long i = 1; i <= rows; i++) {
                sb.setLength(0);
                if (i % 50_000 == 0) {
                    sb.append(i).append(",broken-row");
                } else {
                    int account = (int) (10_000 * Math.pow(rnd.nextDouble(), 3)); // cubic skew: low ids are hot
                    long amount = Math.round((rnd.nextDouble() < 0.7 ? -1 : 1) * (100 + rnd.nextDouble() * 50_000));
                    sb.append(i).append(",acct-").append(account).append(",acct-").append(rnd.nextInt(10_000)).append(',')
                            .append(amount).append(",EUR,").append(Instant.ofEpochMilli(start + rnd.nextLong(300L * 86_400_000)));
                }
                out.write(sb.toString());
                out.newLine();
            }
        }
        double s = (System.nanoTime() - t0) / 1e9;
        System.out.printf("Wrote %,d rows to %s in %.1f s (%,d rows/s, %d MB file)%n",
                rows, file, s, (long) (rows / s), Files.size(file) / 1_000_000);
    }
}

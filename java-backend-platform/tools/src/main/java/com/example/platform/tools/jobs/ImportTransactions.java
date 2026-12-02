package com.example.platform.tools.jobs;

import org.postgresql.PGConnection;
import org.postgresql.copy.CopyIn;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.Statement;

/**
 * Bulk-loads a big CSV into Postgres in CONSTANT memory with COPY.
 *
 * <pre>  file ──read line by line──▶ validate ──64 KB chunks──▶ COPY ... FROM STDIN
 *                                    └──▶ rejects file (bad line + reason)</pre>
 *
 * <ul>
 *   <li>COPY streams all rows in one command: typically 10-50x faster than INSERTs, which
 *       pay a network round trip and a parse per row (or per batch).</li>
 *   <li>Only one chunk is in memory at a time, whatever the file size.</li>
 *   <li>Load first, index afterwards: building an index once is far cheaper than
 *       updating it for every row.</li>
 *   <li>Batch jobs need different settings from APIs: no 5 s statement timeout here.</li>
 * </ul>
 * Run: java -cp tools/target/tools.jar com.example.platform.tools.jobs.ImportTransactions [file]
 */
public class ImportTransactions {

    public static void main(String[] args) throws Exception {
        Path file = Path.of(args.length > 0 ? args[0] : "data/transactions.csv");
        String url = System.getenv().getOrDefault("DATABASE_URL", "jdbc:postgresql://localhost:5432/platform_java");
        try (Connection c = DriverManager.getConnection(url, System.getenv().getOrDefault("DATABASE_USER", "postgres"), System.getenv("DATABASE_PASSWORD"))) {
            try (Statement st = c.createStatement()) {
                st.execute("set statement_timeout = 0");
                st.execute("create schema if not exists analytics");
                st.execute("""
                        create table if not exists analytics.imported_transactions (
                          id bigint primary key, account_id text not null, counterparty text not null,
                          amount_cents bigint not null, currency char(3) not null, booked_at timestamptz not null)""");
                st.execute("drop index if exists analytics.imported_transactions_account_idx");
                st.execute("truncate analytics.imported_transactions");
            }
            long accepted = 0;
            long rejected = 0;
            long peakHeap = 0;
            long t0 = System.nanoTime();
            CopyIn copy = c.unwrap(PGConnection.class).getCopyAPI().copyIn(
                    "COPY analytics.imported_transactions (id, account_id, counterparty, amount_cents, currency, booked_at) FROM STDIN WITH (FORMAT csv)");
            try (BufferedReader in = Files.newBufferedReader(file);
                 BufferedWriter rejects = Files.newBufferedWriter(Path.of(file + ".rejects"))) {
                StringBuilder chunk = new StringBuilder(80_000);
                String line;
                while ((line = in.readLine()) != null) {
                    try {
                        if (Csv.parse(line) == null) continue; // header
                    } catch (IllegalArgumentException bad) {
                        rejected++;
                        rejects.write(bad.getMessage() + "\t" + line);
                        rejects.newLine();
                        continue;
                    }
                    accepted++;
                    chunk.append(line).append('\n');
                    if (chunk.length() > 64_000) {
                        byte[] bytes = chunk.toString().getBytes(StandardCharsets.UTF_8);
                        copy.writeToCopy(bytes, 0, bytes.length);
                        chunk.setLength(0);
                        Runtime rt = Runtime.getRuntime();
                        peakHeap = Math.max(peakHeap, rt.totalMemory() - rt.freeMemory());
                    }
                }
                byte[] bytes = chunk.toString().getBytes(StandardCharsets.UTF_8);
                copy.writeToCopy(bytes, 0, bytes.length);
                copy.endCopy();
            } catch (Exception e) {
                if (copy.isActive()) copy.cancelCopy();
                throw e;
            }
            double loadS = (System.nanoTime() - t0) / 1e9;

            long t1 = System.nanoTime();
            try (Statement st = c.createStatement()) {
                st.execute("create index imported_transactions_account_idx on analytics.imported_transactions (account_id, booked_at)");
                st.execute("analyze analytics.imported_transactions");
            }
            System.out.printf("Loaded %,d rows in %.1f s (%,d rows/s), peak heap used %d MB%n",
                    accepted, loadS, (long) (accepted / loadS), peakHeap / 1_000_000);
            System.out.printf("Rejected %d invalid rows -> %s.rejects%n", rejected, file);
            System.out.printf("Built index afterwards in %.1f s%n", (System.nanoTime() - t1) / 1e9);
        }
    }
}

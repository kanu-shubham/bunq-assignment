package com.example.platform.tools.jobs;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;

/**
 * OFFSET vs KEYSET pagination on the imported 1M rows (run ImportTransactions first).
 * OFFSET n makes Postgres produce and throw away n rows; keyset ("where id > last")
 * seeks straight to the page through the primary-key index.
 */
public class PaginationBench {

    public static void main(String[] args) throws Exception {
        String url = System.getenv().getOrDefault("DATABASE_URL", "jdbc:postgresql://localhost:5432/platform_java");
        try (Connection c = DriverManager.getConnection(url, "postgres", null)) {
            long n = scalar(c, "select count(*) from analytics.imported_transactions");
            System.out.printf("Table has %,d rows. Fetching 50 rows at increasing depth:%n%n", n);
            System.out.println("depth        OFFSET      KEYSET");
            for (long depth : new long[]{0, 10_000, 100_000, 500_000, n * 9 / 10}) {
                double offset = time(c, "select * from analytics.imported_transactions order by id limit 50 offset ?", depth);
                long lastId = depth == 0 ? 0 : scalar(c, "select id from analytics.imported_transactions order by id limit 1 offset " + (depth - 1));
                double keyset = time(c, "select * from analytics.imported_transactions where id > ? order by id limit 50", lastId);
                System.out.printf("%-10s %7.2f ms  %7.2f ms%n", String.format("%,d", depth), offset, keyset);
            }
        }
    }

    static long scalar(Connection c, String sql) throws Exception {
        try (var st = c.createStatement(); ResultSet rs = st.executeQuery(sql)) {
            rs.next();
            return rs.getLong(1);
        }
    }

    static double time(Connection c, String sql, long param) throws Exception {
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setLong(1, param);
            for (int i = 0; i < 2; i++) drain(ps); // warm up
            long t0 = System.nanoTime();
            for (int i = 0; i < 5; i++) drain(ps);
            return (System.nanoTime() - t0) / 5 / 1e6;
        }
    }

    static void drain(PreparedStatement ps) throws Exception {
        try (ResultSet rs = ps.executeQuery()) {
            while (rs.next()) rs.getLong(1);
        }
    }
}

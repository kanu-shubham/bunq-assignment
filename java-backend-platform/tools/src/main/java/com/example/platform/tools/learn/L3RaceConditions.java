package com.example.platform.tools.learn;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.LongAdder;

/**
 * RACE CONDITIONS, in memory and in the database.
 * Run (part 2 needs Postgres): java -cp tools/target/tools.jar com.example.platform.tools.learn.L3RaceConditions
 */
public class L3RaceConditions {

    static int plain;
    static volatile int volatileCounter;
    static long locked;

    static long timed(Runnable increment) throws Exception {
        long t0 = System.nanoTime();
        try (var exec = Executors.newFixedThreadPool(8)) {
            for (int t = 0; t < 8; t++) exec.submit(() -> { for (int i = 0; i < 1_000_000; i++) increment.run(); });
        }
        return (System.nanoTime() - t0) / 1_000_000;
    }

    public static void main(String[] args) throws Exception {
        System.out.println("Part 1: 8 threads x 1,000,000 increments. Correct total: 8,000,000\n");
        AtomicLong atomic = new AtomicLong();
        LongAdder adder = new LongAdder();
        Object lock = new Object();
        long ms;
        ms = timed(() -> plain++);
        System.out.printf("  int++                %,12d  %4d ms  lost updates: read, add, write are 3 steps%n", plain, ms);
        ms = timed(() -> volatileCounter++);
        System.out.printf("  volatile int++       %,12d  %4d ms  volatile = visibility, NOT atomicity%n", volatileCounter, ms);
        ms = timed(() -> { synchronized (lock) { locked++; } });
        System.out.printf("  synchronized         %,12d  %4d ms  correct; threads queue for the lock%n", locked, ms);
        ms = timed(atomic::incrementAndGet);
        System.out.printf("  AtomicLong           %,12d  %4d ms  correct; lock-free compare-and-swap%n", atomic.get(), ms);
        ms = timed(adder::increment);
        System.out.printf("  LongAdder            %,12d  %4d ms  correct; per-thread cells, best under contention%n", adder.sum(), ms);

        System.out.println("\nPart 2: 100 concurrent withdrawals of 1 from a balance of 50 (Postgres). Correct: 50 succeed, balance 0\n");
        String url = System.getenv().getOrDefault("DATABASE_URL", "jdbc:postgresql://localhost:5432/platform_java");
        try (Connection c = DriverManager.getConnection(url, "postgres", null); Statement st = c.createStatement()) {
            st.execute("create table if not exists public.demo_wallet (id int primary key, balance int not null, version int not null default 0)");
        }
        db(url, "read-modify-write in Java", c -> {
            int balance = query(c, "select balance from public.demo_wallet where id = 1");
            if (balance <= 0) return false;
            update(c, "update public.demo_wallet set balance = " + (balance - 1) + " where id = 1");
            return true;
        });
        db(url, "atomic conditional UPDATE", c -> update(c, "update public.demo_wallet set balance = balance - 1 where id = 1 and balance > 0") == 1);
        db(url, "SELECT ... FOR UPDATE", c -> {
            c.setAutoCommit(false);
            try {
                int balance = query(c, "select balance from public.demo_wallet where id = 1 for update");
                boolean ok = balance > 0;
                if (ok) update(c, "update public.demo_wallet set balance = balance - 1 where id = 1");
                c.commit();
                return ok;
            } catch (SQLException e) {
                c.rollback();
                throw e;
            }
        });
        db(url, "optimistic (version + retry)", c -> {
            for (int attempt = 0; attempt < 500; attempt++) {
                int balance, version;
                try (Statement s = c.createStatement(); ResultSet rs = s.executeQuery("select balance, version from public.demo_wallet where id = 1")) {
                    rs.next();
                    balance = rs.getInt(1);
                    version = rs.getInt(2);
                }
                if (balance <= 0) return false;
                if (update(c, "update public.demo_wallet set balance = balance - 1, version = version + 1 where id = 1 and version = " + version) == 1) return true;
            }
            return false;
        });
        try (Connection c = DriverManager.getConnection(url, "postgres", null); Statement st = c.createStatement()) {
            st.execute("drop table public.demo_wallet");
        }
    }

    interface Withdraw {
        boolean run(Connection c) throws SQLException;
    }

    static void db(String url, String label, Withdraw withdraw) throws Exception {
        try (Connection c = DriverManager.getConnection(url, "postgres", null); Statement st = c.createStatement()) {
            st.execute("insert into public.demo_wallet values (1, 50, 0) on conflict (id) do update set balance = 50, version = 0");
        }
        List<Callable<Boolean>> tasks = new ArrayList<>();
        for (int i = 0; i < 100; i++) tasks.add(() -> {
            try (Connection c = DriverManager.getConnection(url, "postgres", null)) {
                return withdraw.run(c);
            }
        });
        int ok = 0;
        try (var exec = Executors.newVirtualThreadPerTaskExecutor()) {
            for (Future<Boolean> f : exec.invokeAll(tasks)) if (f.get()) ok++;
        }
        int balance;
        try (Connection c = DriverManager.getConnection(url, "postgres", null)) {
            balance = query(c, "select balance from public.demo_wallet where id = 1");
        }
        System.out.printf("  %-30s succeeded: %3d  final balance: %3d  %s%n", label, ok, balance, ok == 50 && balance == 0 ? "correct" : "WRONG");
    }

    static int query(Connection c, String sql) throws SQLException {
        try (Statement s = c.createStatement(); ResultSet rs = s.executeQuery(sql)) {
            rs.next();
            return rs.getInt(1);
        }
    }

    static int update(Connection c, String sql) throws SQLException {
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            return ps.executeUpdate();
        }
    }
}

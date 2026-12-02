package com.example.platform.tools.learn;

import java.lang.management.ManagementFactory;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;

/**
 * DEADLOCK: thread 1 holds A and wants B; thread 2 holds B and wants A. Both wait forever.
 * The same happens in the database when two transfers lock the same two accounts in
 * opposite order, which is why LedgerService locks accounts sorted by id.
 *
 * Run: java -cp tools/target/tools.jar com.example.platform.tools.learn.L4Deadlocks
 */
public class L4Deadlocks {

    static final ReentrantLock A = new ReentrantLock();
    static final ReentrantLock B = new ReentrantLock();

    static Thread transfer(String name, ReentrantLock first, ReentrantLock second, CountDownLatch bothHoldFirst) {
        Thread t = Thread.ofPlatform().name(name).daemon().start(() -> {
            first.lock();
            try {
                bothHoldFirst.countDown();
                try {
                    bothHoldFirst.await();
                } catch (InterruptedException e) {
                    return;
                }
                second.lock();
                second.unlock();
            } finally {
                first.unlock();
            }
        });
        return t;
    }

    public static void main(String[] args) throws Exception {
        System.out.println("1. Opposite lock order (A then B, and B then A):");
        CountDownLatch latch = new CountDownLatch(2);
        transfer("transfer-1", A, B, latch);
        transfer("transfer-2", B, A, latch);
        Thread.sleep(300);
        long[] dead = ManagementFactory.getThreadMXBean().findDeadlockedThreads();
        System.out.printf("   JVM reports %d deadlocked threads (the same check jstack does). They will never finish.%n",
                dead == null ? 0 : dead.length);

        System.out.println("\n2. Same order for everyone (always lock the lower id first):");
        ReentrantLock c = new ReentrantLock();
        ReentrantLock d = new ReentrantLock();
        CountDownLatch latch2 = new CountDownLatch(1); // no rendezvous needed: order prevents the cycle
        latch2.countDown();
        Thread t1 = transfer("ordered-1", c, d, latch2);
        Thread t2 = transfer("ordered-2", c, d, latch2);
        t1.join(1000);
        t2.join(1000);
        System.out.printf("   both finished: %b%n", !t1.isAlive() && !t2.isAlive());

        System.out.println("\n3. Defence in depth: tryLock with a timeout instead of waiting forever:");
        boolean got = B.tryLock(200, TimeUnit.MILLISECONDS); // B is held by a deadlocked thread
        System.out.printf("   tryLock(200 ms) on the stuck lock returned %b, so the caller can back off and retry.%n", got);
        System.out.println("""

                Postgres detects deadlocks itself after deadlock_timeout (1 s) and aborts one
                transaction (SQLSTATE 40P01). Transactions.java retries those, but ordered locking
                means they should not happen at all. The test oppositeDirectionTransfersDoNotDeadlock
                runs 200 opposite-direction transfers at once to prove it.""");
    }
}

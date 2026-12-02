package com.example.platform.tools.learn;

/**
 * THE JAVA MEMORY MODEL: without volatile (or a lock), one thread may NEVER see another
 * thread's write. The JIT is allowed to hoist the read out of the loop.
 *
 * Run: java -cp tools/target/tools.jar com.example.platform.tools.learn.L5Visibility
 */
public class L5Visibility {

    static boolean stopPlain;
    static volatile boolean stopVolatile;

    public static void main(String[] args) throws Exception {
        Thread plain = Thread.ofPlatform().daemon().start(() -> { long n = 0; while (!stopPlain) n++; });
        Thread vol = Thread.ofPlatform().daemon().start(() -> { long n = 0; while (!stopVolatile) n++; });
        Thread.sleep(500); // let the JIT compile the loops
        stopPlain = true;
        stopVolatile = true;
        plain.join(1000);
        vol.join(1000);
        System.out.printf("plain boolean flag:    loop stopped = %b%n", !plain.isAlive());
        System.out.printf("volatile boolean flag: loop stopped = %b%n", !vol.isAlive());
        System.out.println("""

                The plain loop usually never stops: the compiled code read the flag once and kept
                the value in a register. volatile forces every read to see the latest write
                (a "happens-before" edge). RelayLoop.running is volatile for exactly this reason:
                the shutdown thread writes it, the relay thread reads it.
                Rule: share mutable state between threads only through volatile, a lock,
                an Atomic*, or a concurrent collection.""");
    }
}

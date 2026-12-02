package com.example.platform.tools.learn;

import java.util.Arrays;
import java.util.SplittableRandom;

/**
 * TAIL LATENCY AT SCALE: a backend answers in ~10 ms but 1% of calls take ~250 ms.
 * A request that fans out to N backends and waits for all is slow when ANY is slow:
 * P(slow) = 1 - 0.99^N. Hedging after ~p95 removes most of the tail.
 *
 * Run: java -cp tools/target/tools.jar com.example.platform.tools.learn.L6TailLatency
 */
public class L6TailLatency {

    static final SplittableRandom RND = new SplittableRandom(1);

    static double backend() {
        return RND.nextDouble() < 0.01 ? 200 + RND.nextDouble() * 100 : 8 + RND.nextDouble() * 4;
    }

    static double pct(double[] xs, double p) {
        double[] s = xs.clone();
        Arrays.sort(s);
        return s[(int) ((s.length - 1) * p)];
    }

    public static void main(String[] args) {
        int requests = 20_000;
        System.out.println("N backends     p50      p95      p99    requests hit by a slow call");
        for (int n : new int[]{1, 10, 100}) {
            double[] lat = new double[requests];
            int slow = 0;
            for (int r = 0; r < requests; r++) {
                double max = 0;
                for (int i = 0; i < n; i++) max = Math.max(max, backend());
                lat[r] = max;
                if (max > 100) slow++;
            }
            System.out.printf("%-10d %6.0f ms %6.0f ms %6.0f ms   %.0f%%%n", n, pct(lat, 0.5), pct(lat, 0.95), pct(lat, 0.99), 100.0 * slow / requests);
        }
        double[] hedged = new double[requests];
        long extra = 0;
        for (int r = 0; r < requests; r++) {
            double max = 0;
            for (int i = 0; i < 100; i++) {
                double first = backend();
                double l = first;
                if (first > 15) {
                    extra++;
                    l = Math.min(first, 15 + backend());
                }
                max = Math.max(max, l);
            }
            hedged[r] = max;
        }
        System.out.printf("%nWith a hedge after 15 ms, N = 100:%n           %6.0f ms %6.0f ms %6.0f ms   for %.1f%% extra backend calls%n",
                pct(hedged, 0.5), pct(hedged, 0.95), pct(hedged, 0.99), 100.0 * extra / (requests * 100.0));
        System.out.println("""

                At N = 100 the 1% tail becomes the typical case. One hedge fixes every request
                except those where a call AND its hedge were both slow (about 1 request in 100
                at N = 100), which is why p99 stays high: a second hedge, or fewer fan-out calls,
                fixes that too. See platform-common Hedge.java.""");
    }
}

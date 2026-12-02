package com.example.platform.common.util;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Map;
import java.util.TreeMap;

/**
 * CONSISTENT HASHING: maps keys (accounts) to nodes (shards, cache servers) so that
 * adding or removing a node moves only about 1/N of the keys.
 *
 * <p>With {@code hash(key) % N}, going from 4 to 5 nodes moves ~80% of keys: every cache
 * goes cold at once and data must be reshuffled. On a ring, a key belongs to the first
 * node point clockwise from its hash. Virtual nodes (many points per node) even out load.
 * A {@link TreeMap} gives "first point at or after the hash" in O(log n) with ceilingEntry.
 */
public class ConsistentHashRing {

    private final TreeMap<Long, String> ring = new TreeMap<>();
    private final int virtualNodes;

    public ConsistentHashRing(int virtualNodes) {
        this.virtualNodes = virtualNodes;
    }

    public synchronized void add(String node) {
        for (int i = 0; i < virtualNodes; i++) ring.put(hash(node + "#" + i), node);
    }

    public synchronized void remove(String node) {
        ring.values().removeIf(node::equals);
    }

    public synchronized String nodeFor(String key) {
        if (ring.isEmpty()) throw new IllegalStateException("ring is empty");
        Map.Entry<Long, String> e = ring.ceilingEntry(hash(key));
        return (e != null ? e : ring.firstEntry()).getValue(); // wrap around the ring
    }

    static long hash(String value) {
        try {
            byte[] d = MessageDigest.getInstance("MD5").digest(value.getBytes(StandardCharsets.UTF_8));
            return ((long) (d[0] & 0xff) << 24) | ((d[1] & 0xff) << 16) | ((d[2] & 0xff) << 8) | (d[3] & 0xff);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}

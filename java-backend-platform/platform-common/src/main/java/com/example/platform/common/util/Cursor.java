package com.example.platform.common.util;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

/**
 * KEYSET pagination cursor. "OFFSET 100000" makes the database read and discard 100,000
 * rows; "WHERE id &lt; :lastSeen" jumps there through the index, so every page is equally
 * fast. The cursor is opaque to clients so the format can change later.
 */
public final class Cursor {

    private Cursor() {
    }

    public static String encode(long lastId) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(("id:" + lastId).getBytes(StandardCharsets.UTF_8));
    }

    public static long decode(String cursor) {
        try {
            String raw = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.UTF_8);
            if (!raw.startsWith("id:")) throw new IllegalArgumentException();
            return Long.parseLong(raw.substring(3));
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("Invalid cursor");
        }
    }
}

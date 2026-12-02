package com.example.platform.tools.jobs;

import java.util.regex.Pattern;

/** CSV format shared by the jobs: id,account_id,counterparty,amount_cents,currency,booked_at */
public final class Csv {

    public static final String HEADER = "id,account_id,counterparty,amount_cents,currency,booked_at";
    private static final Pattern DIGITS = Pattern.compile("\\d+");
    private static final Pattern AMOUNT = Pattern.compile("-?\\d+");
    private static final Pattern CURRENCY = Pattern.compile("[A-Z]{3}");

    public record Row(long id, String accountId, String counterparty, long amountCents, String currency, String bookedAt) {
    }

    private Csv() {
    }

    /** Returns null for the header; throws IllegalArgumentException with the reason for a bad line. */
    public static Row parse(String line) {
        if (line.startsWith("id,")) return null;
        String[] f = line.split(",", -1);
        if (f.length != 6) throw new IllegalArgumentException("expected 6 fields, got " + f.length);
        if (!DIGITS.matcher(f[0]).matches()) throw new IllegalArgumentException("id is not a positive integer");
        if (!AMOUNT.matcher(f[3]).matches()) throw new IllegalArgumentException("amount is not an integer");
        if (!CURRENCY.matcher(f[4]).matches()) throw new IllegalArgumentException("bad currency");
        if (f[5].length() < 20 || f[5].charAt(4) != '-' || f[5].charAt(10) != 'T') throw new IllegalArgumentException("bad date");
        return new Row(Long.parseLong(f[0]), f[1], f[2], Long.parseLong(f[3]), f[4], f[5]);
    }
}

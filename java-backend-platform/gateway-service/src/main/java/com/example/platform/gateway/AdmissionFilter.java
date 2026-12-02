package com.example.platform.gateway;

import com.example.platform.common.ratelimit.RateLimiter;
import com.example.platform.common.resilience.Bulkhead;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;

/**
 * Admission control for /v1/** (health and metrics are never limited):
 * <ol>
 *   <li>Load shedding: no free slot among maxInFlight → 503 at once. Semaphore.tryAcquire
 *       checks AND reserves atomically; "if (count &lt; max) count++" by hand would let
 *       concurrent threads all pass the check (the Node version of this gateway had that
 *       exact race until a test caught it).</li>
 *   <li>Rate limiting per client (x-api-key or IP), shared via Redis → 429 + Retry-After.</li>
 * </ol>
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class AdmissionFilter extends OncePerRequestFilter {

    private final Bulkhead admission;
    private final RateLimiter rateLimiter;

    public AdmissionFilter(Bulkhead admission, RateLimiter rateLimiter) {
        this.admission = admission;
        this.rateLimiter = rateLimiter;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !request.getRequestURI().startsWith("/v1/");
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if (!admission.tryAcquire()) {
            reject(res, 503, "1", "OVERLOADED", "Server busy, retry shortly");
            return;
        }
        try {
            String client = req.getHeader("x-api-key") != null ? req.getHeader("x-api-key") : req.getRemoteAddr();
            RateLimiter.Decision d = rateLimiter.tryAcquire(client);
            res.setHeader("ratelimit-remaining", String.valueOf(d.remaining()));
            if (!d.allowed()) {
                reject(res, 429, String.valueOf(Math.max(1, (d.retryAfterMillis() + 999) / 1000)), "RATE_LIMITED", "Too many requests");
                return;
            }
            chain.doFilter(req, res);
        } finally {
            admission.release();
        }
    }

    private static void reject(HttpServletResponse res, int status, String retryAfter, String code, String message) throws IOException {
        res.setStatus(status);
        res.setHeader("retry-after", retryAfter);
        res.setContentType("application/json");
        res.getWriter().write("{\"error\":{\"code\":\"" + code + "\",\"message\":\"" + message + "\"}}");
    }
}

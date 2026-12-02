package com.example.platform.spring;

import com.example.platform.common.context.RequestContext;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.UUID;

/**
 * Runs first on every request:
 * <ul>
 *   <li>request id: reuse the caller's x-request-id or create one; return it; put it in the
 *       logging MDC so every log line of this request carries it</li>
 *   <li>deadline: x-request-deadline (epoch ms) from the caller limits how long we may work.
 *       Edge services (the gateway) set {@code platform.request-budget-ms} to start the clock.</li>
 * </ul>
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class RequestTracingFilter extends OncePerRequestFilter {

    private final long defaultBudgetMs;

    public RequestTracingFilter(@Value("${platform.request-budget-ms:0}") long defaultBudgetMs) {
        this.defaultBudgetMs = defaultBudgetMs;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        String requestId = req.getHeader("x-request-id");
        if (requestId == null || requestId.isBlank() || requestId.length() > 100) requestId = UUID.randomUUID().toString();
        String deadlineHeader = req.getHeader("x-request-deadline");
        long deadline = deadlineHeader != null ? parse(deadlineHeader)
                : defaultBudgetMs > 0 ? System.currentTimeMillis() + defaultBudgetMs : RequestContext.NO_DEADLINE;

        res.setHeader("x-request-id", requestId);
        RequestContext.set(new RequestContext(requestId, deadline));
        MDC.put("requestId", requestId);
        try {
            chain.doFilter(req, res);
        } finally {
            RequestContext.clear(); // threads can be reused: never leak one request's context into the next
            MDC.remove("requestId");
        }
    }

    private static long parse(String value) {
        try {
            return Long.parseLong(value);
        } catch (NumberFormatException e) {
            return RequestContext.NO_DEADLINE;
        }
    }
}

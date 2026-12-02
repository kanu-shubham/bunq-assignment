package com.example.platform.spring;

import com.example.platform.common.resilience.Bulkhead;
import com.example.platform.common.resilience.CircuitBreaker;
import com.example.platform.common.resilience.TimeoutException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingRequestHeaderException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;

import java.net.http.HttpTimeoutException;
import java.util.Map;
import java.util.stream.Collectors;

/** One JSON error shape for every service: {"error": {"code": ..., "message": ...}}. */
@RestControllerAdvice
public class GlobalExceptionHandler {

    private static final Logger log = LoggerFactory.getLogger(GlobalExceptionHandler.class);

    private static ResponseEntity<Map<String, Object>> error(int status, String code, String message) {
        return ResponseEntity.status(status).body(Map.of("error", Map.of("code", code, "message", message)));
    }

    @ExceptionHandler(ApiException.class)
    ResponseEntity<Map<String, Object>> api(ApiException e) {
        return error(e.status(), e.code(), e.getMessage());
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    ResponseEntity<Map<String, Object>> validation(MethodArgumentNotValidException e) {
        String msg = e.getBindingResult().getFieldErrors().stream()
                .map(f -> f.getField() + " " + f.getDefaultMessage()).sorted().collect(Collectors.joining(", "));
        return error(400, "VALIDATION", msg);
    }

    @ExceptionHandler({HttpMessageNotReadableException.class, MissingRequestHeaderException.class,
            MethodArgumentTypeMismatchException.class, IllegalArgumentException.class})
    ResponseEntity<Map<String, Object>> badRequest(Exception e) {
        return error(400, "BAD_REQUEST", e.getMessage());
    }

    @ExceptionHandler({CircuitBreaker.OpenException.class, Bulkhead.FullException.class})
    ResponseEntity<Map<String, Object>> unavailable(RuntimeException e) {
        return ResponseEntity.status(503).header("retry-after", "1")
                .body(Map.of("error", Map.of("code", "UNAVAILABLE", "message", e.getMessage())));
    }

    @ExceptionHandler({TimeoutException.class, HttpTimeoutException.class})
    ResponseEntity<Map<String, Object>> timeout(Exception e) {
        return error(504, "TIMEOUT", e.getMessage());
    }

    /** A dependency kept failing: pass on 503/429, otherwise 502 Bad Gateway (not our own 500). */
    @ExceptionHandler(UpstreamException.class)
    ResponseEntity<Map<String, Object>> upstream(UpstreamException e) {
        int status = e.status() == 503 || e.status() == 429 ? e.status() : 502;
        return error(status, "UPSTREAM_ERROR", e.getMessage());
    }

    @ExceptionHandler(Exception.class)
    ResponseEntity<Map<String, Object>> unexpected(Exception e) {
        log.error("unhandled error", e);
        return error(500, "INTERNAL", "Internal error");
    }
}

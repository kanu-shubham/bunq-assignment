package com.example.platform.gateway;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Configuration;

/** Typed, validated-at-startup configuration (application.yml: gateway.*). */
@ConfigurationProperties("gateway")
public record GatewayProperties(String ledgerUrl, long ledgerTimeoutMs, long rateLimitCapacity,
                                double rateLimitRefillPerSec, int maxInFlight, long cacheTtlMs) {

    @Configuration
    @EnableConfigurationProperties(GatewayProperties.class)
    static class Enable {
    }
}

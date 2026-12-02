package com.example.platform.ledger;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.ConcurrencyFailureException;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.concurrent.ThreadLocalRandom;
import java.util.function.Supplier;

/**
 * Runs work in a database transaction and retries it on deadlock or serialization
 * failure (Spring translates SQLSTATE 40P01/40001 into ConcurrencyFailureException).
 * Safe to retry because the failed transaction was rolled back completely.
 *
 * <p>Why programmatic instead of @Transactional? The retry must wrap the WHOLE
 * transaction; a retry inside @Transactional would reuse the already-failed one.
 */
@Component
public class Transactions {

    private static final Logger log = LoggerFactory.getLogger(Transactions.class);
    private final TransactionTemplate template;

    public Transactions(PlatformTransactionManager txManager) {
        this.template = new TransactionTemplate(txManager);
    }

    public <T> T inTransaction(Supplier<T> work) {
        for (int attempt = 1; ; attempt++) {
            try {
                return template.execute(status -> work.get());
            } catch (ConcurrencyFailureException e) {
                if (attempt >= 3) throw e;
                log.warn("retrying transaction after {}", e.getClass().getSimpleName());
                try {
                    Thread.sleep(ThreadLocalRandom.current().nextLong(1, 20L * attempt));
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw e;
                }
            }
        }
    }
}

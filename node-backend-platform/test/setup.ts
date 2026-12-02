// Loaded before any test file (node --import), so it runs before the logger is created.
process.env.LOG_LEVEL ??= 'silent';

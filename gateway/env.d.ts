declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    RATE_LIMITER: RateLimit;
    UPSTREAM_URL: string;
    REGIONAL_UPSTREAMS?: string;
    MODAL_KEY: string;
    MODAL_SECRET: string;
    TEST_MIGRATIONS: import("@cloudflare/vitest-plugin").D1Migration[];
  }
}

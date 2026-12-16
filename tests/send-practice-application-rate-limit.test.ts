// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  createHandler,
  createRateLimiter,
  type RateLimiter,
  type EmailDelivery,
  type WorksheetEmail,
} from "../supabase/functions/send-practice-application/handler.ts";
import sample from "./fixtures/email-sample";

/**
 * Security tests verifying mitigation of:
 * "Unauthenticated application endpoints can repeatedly trigger outbound email delivery"
 *
 * These tests confirm that the rate limiter prevents:
 * 1. Individual clients from flooding the endpoint
 * 2. Anonymous callers from exhausting the global quota
 * 3. Repeated email delivery without admission control
 */

function createValidPayload() {
  const payload = structuredClone(sample);
  payload.drivingRecord.drv_valid_license = true;
  payload.residencyTravel.res_lived_us_5y = true;
  payload.occupationFinancial.occ_full_time_6mo = true;
  payload.occupationFinancial.occ_current_occupation = "Software Engineer";
  payload.consents.consent_contact = true;
  payload.consents.consent_disclaimer = true;
  // Fill in required contact fields for submission
  payload.optionalContact.contact_name = "John Doe";
  payload.optionalContact.contact_email = "john.doe@example.com";
  payload.optionalContact.contact_phone = "555-123-4567";
  return {
    application: payload,
  };
}

describe("Rate limiter - per-client limits", () => {
  it("allows requests within the per-client limit", () => {
    const limiter = createRateLimiter({
      clientMax: 3,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const result1 = limiter("192.168.1.1");
    expect(result1.allowed).toBe(true);
    expect(result1.retryAfterSeconds).toBe(0);

    const result2 = limiter("192.168.1.1");
    expect(result2.allowed).toBe(true);

    const result3 = limiter("192.168.1.1");
    expect(result3.allowed).toBe(true);
  });

  it("blocks requests exceeding the per-client limit", () => {
    const limiter = createRateLimiter({
      clientMax: 2,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    limiter("192.168.1.1");
    limiter("192.168.1.1");

    const blocked = limiter("192.168.1.1");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("resets per-client limit after window expires", () => {
    let time = 1000;
    const limiter = createRateLimiter({
      clientMax: 2,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 3600_000,
      now: () => time,
    });

    limiter("192.168.1.1");
    limiter("192.168.1.1");

    const blocked = limiter("192.168.1.1");
    expect(blocked.allowed).toBe(false);

    // Advance time past the client window
    time = 1000 + 60_001;

    const allowed = limiter("192.168.1.1");
    expect(allowed.allowed).toBe(true);
  });

  it("tracks different clients independently", () => {
    const limiter = createRateLimiter({
      clientMax: 2,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    limiter("192.168.1.1");
    limiter("192.168.1.1");

    const client1Blocked = limiter("192.168.1.1");
    expect(client1Blocked.allowed).toBe(false);

    // Different client should still be allowed
    const client2 = limiter("192.168.1.2");
    expect(client2.allowed).toBe(true);
  });
});

describe("Rate limiter - global limits", () => {
  it("blocks all requests when global limit is reached", () => {
    const limiter = createRateLimiter({
      clientMax: 10,
      clientWindowMs: 60_000,
      globalMax: 3,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    limiter("192.168.1.1");
    limiter("192.168.1.2");
    limiter("192.168.1.3");

    const blocked = limiter("192.168.1.4");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("resets global limit after window expires", () => {
    let time = 1000;
    const limiter = createRateLimiter({
      clientMax: 10,
      clientWindowMs: 60_000,
      globalMax: 2,
      globalWindowMs: 60_000,
      now: () => time,
    });

    limiter("192.168.1.1");
    limiter("192.168.1.2");

    const blocked = limiter("192.168.1.3");
    expect(blocked.allowed).toBe(false);

    // Advance time past the global window
    time = 1000 + 60_001;

    const allowed = limiter("192.168.1.4");
    expect(allowed.allowed).toBe(true);
  });

  it("enforces global limit even for anonymous requests", () => {
    const limiter = createRateLimiter({
      clientMax: 10,
      clientWindowMs: 60_000,
      globalMax: 3,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    // Anonymous requests (null client key)
    limiter(null);
    limiter(null);
    limiter(null);

    const blocked = limiter(null);
    expect(blocked.allowed).toBe(false);
  });
});

describe("Rate limiter - client tracking bounds", () => {
  it("cleans up expired client entries when approaching limit", () => {
    let time = 1000;
    const limiter = createRateLimiter({
      clientMax: 2,
      clientWindowMs: 60_000,
      globalMax: 100_000,
      globalWindowMs: 3600_000,
      now: () => time,
    });

    // Create many clients
    for (let i = 0; i < 100; i++) {
      limiter(`192.168.1.${i}`);
    }

    // Advance time to expire old entries
    time = 1000 + 60_001;

    // Should still accept new clients after cleanup
    const result = limiter("192.168.2.1");
    expect(result.allowed).toBe(true);
  });

  it("fails closed when client map is saturated", () => {
    const limiter = createRateLimiter({
      clientMax: 2,
      clientWindowMs: 60_000,
      globalMax: 100_000,
      globalWindowMs: 3600_000,
      now: () => 1000,
    });

    // Fill up the client map (MAX_TRACKED_CLIENTS = 10,000)
    for (let i = 0; i < 10_000; i++) {
      limiter(`client-${i}`);
    }

    // Attempt to add a new client when map is full
    const blocked = limiter("new-client");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });
});

describe("Handler integration - rate limit enforcement", () => {
  function createMockDelivery(): EmailDelivery {
    return {
      configured: true,
      send: async (message: WorksheetEmail) => {
        return new Response(JSON.stringify({ id: "test-email-id" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    };
  }

  it("blocks repeated requests from the same client", async () => {
    const limiter = createRateLimiter({
      clientMax: 2,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: createMockDelivery(),
      rateLimit: limiter,
    });

    const payload = createValidPayload();

    // First request should succeed
    const req1 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "192.168.1.1",
      },
      body: JSON.stringify(payload),
    });
    const res1 = await handler(req1);
    expect(res1.status).toBe(200);

    // Second request should succeed
    const req2 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "192.168.1.1",
      },
      body: JSON.stringify(payload),
    });
    const res2 = await handler(req2);
    expect(res2.status).toBe(200);

    // Third request should be rate limited
    const req3 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "192.168.1.1",
      },
      body: JSON.stringify(payload),
    });
    const res3 = await handler(req3);
    expect(res3.status).toBe(429);

    const body3 = await res3.json();
    expect(body3).toHaveProperty("error");
    expect(body3.error).toContain("Too many submissions");
    expect(res3.headers.get("Retry-After")).toBeTruthy();
  });

  it("enforces global limit across all clients", async () => {
    const limiter = createRateLimiter({
      clientMax: 10,
      clientWindowMs: 60_000,
      globalMax: 2,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: createMockDelivery(),
      rateLimit: limiter,
    });

    const payload = createValidPayload();

    // First client
    const req1 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "192.168.1.1",
      },
      body: JSON.stringify(payload),
    });
    const res1 = await handler(req1);
    expect(res1.status).toBe(200);

    // Second client
    const req2 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "192.168.1.2",
      },
      body: JSON.stringify(payload),
    });
    const res2 = await handler(req2);
    expect(res2.status).toBe(200);

    // Third client should be blocked by global limit
    const req3 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "192.168.1.3",
      },
      body: JSON.stringify(payload),
    });
    const res3 = await handler(req3);
    expect(res3.status).toBe(429);
  });

  it("blocks anonymous requests without client IP", async () => {
    const limiter = createRateLimiter({
      clientMax: 10,
      clientWindowMs: 60_000,
      globalMax: 2,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: createMockDelivery(),
      rateLimit: limiter,
    });

    const payload = createValidPayload();

    // First anonymous request
    const req1 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // No IP headers
      },
      body: JSON.stringify(payload),
    });
    const res1 = await handler(req1);
    expect(res1.status).toBe(200);

    // Second anonymous request
    const req2 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const res2 = await handler(req2);
    expect(res2.status).toBe(200);

    // Third anonymous request should be blocked by global limit
    const req3 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const res3 = await handler(req3);
    expect(res3.status).toBe(429);
  });

  it("extracts client IP from various headers", async () => {
    const limiter = createRateLimiter({
      clientMax: 1,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: createMockDelivery(),
      rateLimit: limiter,
    });

    const payload = createValidPayload();

    // Test cf-connecting-ip header
    const req1 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "192.168.1.1",
      },
      body: JSON.stringify(payload),
    });
    const res1 = await handler(req1);
    expect(res1.status).toBe(200);

    const req2 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "192.168.1.1",
      },
      body: JSON.stringify(payload),
    });
    const res2 = await handler(req2);
    expect(res2.status).toBe(429); // Same IP should be rate limited

    // Test x-real-ip header (different IP)
    const req3 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-real-ip": "192.168.1.2",
      },
      body: JSON.stringify(payload),
    });
    const res3 = await handler(req3);
    expect(res3.status).toBe(200); // Different IP should be allowed

    // Test x-forwarded-for header (different IP)
    const req4 = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "192.168.1.3, 10.0.0.1",
      },
      body: JSON.stringify(payload),
    });
    const res4 = await handler(req4);
    expect(res4.status).toBe(200); // Different IP should be allowed
  });

  it("applies rate limit before email delivery", async () => {
    let emailSendCount = 0;
    const mockDelivery: EmailDelivery = {
      configured: true,
      send: async (message: WorksheetEmail) => {
        emailSendCount++;
        return new Response(JSON.stringify({ id: "test-email-id" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    };

    const limiter = createRateLimiter({
      clientMax: 2,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: mockDelivery,
      rateLimit: limiter,
    });

    const payload = createValidPayload();

    // First two requests should send emails
    await handler(
      new Request("https://example.com/send", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "192.168.1.1",
        },
        body: JSON.stringify(payload),
      })
    );

    await handler(
      new Request("https://example.com/send", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "192.168.1.1",
        },
        body: JSON.stringify(payload),
      })
    );

    expect(emailSendCount).toBe(2);

    // Third request should be blocked before email delivery
    await handler(
      new Request("https://example.com/send", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "192.168.1.1",
        },
        body: JSON.stringify(payload),
      })
    );

    expect(emailSendCount).toBe(2); // Should still be 2, not 3
  });

  it("uses default rate limiter when none is provided", async () => {
    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: createMockDelivery(),
      // No rateLimit provided - should use default
    });

    const payload = createValidPayload();

    // Should still enforce rate limiting with default settings
    const requests = [];
    for (let i = 0; i < 10; i++) {
      requests.push(
        handler(
          new Request("https://example.com/send", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "cf-connecting-ip": "192.168.1.1",
            },
            body: JSON.stringify(payload),
          })
        )
      );
    }

    const responses = await Promise.all(requests);
    const rateLimited = responses.filter((r) => r.status === 429);

    // With default settings (clientMax: 5), at least 5 should be rate limited
    expect(rateLimited.length).toBeGreaterThan(0);
  });
});

describe("Security properties - exploit prevention", () => {
  it("prevents flooding fixed recipient with fabricated applications", async () => {
    let emailsSent = 0;
    const mockDelivery: EmailDelivery = {
      configured: true,
      send: async (message: WorksheetEmail) => {
        emailsSent++;
        expect(message.to).toEqual(["richardparslow@lifepolicypilot.blog"]);
        return new Response(JSON.stringify({ id: `email-${emailsSent}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    };

    const limiter = createRateLimiter({
      clientMax: 3,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: mockDelivery,
      rateLimit: limiter,
    });

    const payload = createValidPayload();

    // Simulate attacker attempting to flood with 10 requests
    const attackRequests = [];
    for (let i = 0; i < 10; i++) {
      attackRequests.push(
        handler(
          new Request("https://example.com/send", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "cf-connecting-ip": "192.168.1.100", // Same attacker IP
            },
            body: JSON.stringify(payload),
          })
        )
      );
    }

    const responses = await Promise.all(attackRequests);
    const successful = responses.filter((r) => r.status === 200);
    const blocked = responses.filter((r) => r.status === 429);

    // Only 3 emails should be sent (clientMax: 3)
    expect(emailsSent).toBe(3);
    expect(successful.length).toBe(3);
    expect(blocked.length).toBe(7);

    // Verify all blocked requests have Retry-After header
    for (const response of blocked) {
      expect(response.headers.get("Retry-After")).toBeTruthy();
    }
  });

  it("prevents exhausting email provider quota via anonymous requests", async () => {
    let emailsSent = 0;
    const mockDelivery: EmailDelivery = {
      configured: true,
      send: async (message: WorksheetEmail) => {
        emailsSent++;
        return new Response(JSON.stringify({ id: `email-${emailsSent}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    };

    const limiter = createRateLimiter({
      clientMax: 100,
      clientWindowMs: 60_000,
      globalMax: 5, // Global limit protects against anonymous flood
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: mockDelivery,
      rateLimit: limiter,
    });

    const payload = createValidPayload();

    // Simulate anonymous attacker (no IP headers) attempting to flood
    const attackRequests = [];
    for (let i = 0; i < 20; i++) {
      attackRequests.push(
        handler(
          new Request("https://example.com/send", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              // No IP headers - anonymous
            },
            body: JSON.stringify(payload),
          })
        )
      );
    }

    const responses = await Promise.all(attackRequests);
    const successful = responses.filter((r) => r.status === 200);

    // Only 5 emails should be sent (globalMax: 5)
    expect(emailsSent).toBe(5);
    expect(successful.length).toBe(5);
  });

  it("enforces rate limit even when Origin header is omitted", async () => {
    let emailsSent = 0;
    const mockDelivery: EmailDelivery = {
      configured: true,
      send: async (message: WorksheetEmail) => {
        emailsSent++;
        return new Response(JSON.stringify({ id: `email-${emailsSent}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    };

    const limiter = createRateLimiter({
      clientMax: 2,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: mockDelivery,
      rateLimit: limiter,
    });

    const payload = createValidPayload();

    // Requests without Origin header (bypassing CORS check)
    const req1 = await handler(
      new Request("https://example.com/send", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "192.168.1.1",
          // No Origin header
        },
        body: JSON.stringify(payload),
      })
    );
    expect(req1.status).toBe(200);

    const req2 = await handler(
      new Request("https://example.com/send", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "192.168.1.1",
          // No Origin header
        },
        body: JSON.stringify(payload),
      })
    );
    expect(req2.status).toBe(200);

    const req3 = await handler(
      new Request("https://example.com/send", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "cf-connecting-ip": "192.168.1.1",
          // No Origin header
        },
        body: JSON.stringify(payload),
      })
    );
    expect(req3.status).toBe(429); // Rate limited

    expect(emailsSent).toBe(2); // Only 2 emails sent despite missing Origin
  });

  it("enforces rate limit even with valid consent fields", async () => {
    let emailsSent = 0;
    const mockDelivery: EmailDelivery = {
      configured: true,
      send: async (message: WorksheetEmail) => {
        emailsSent++;
        return new Response(JSON.stringify({ id: `email-${emailsSent}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    };

    const limiter = createRateLimiter({
      clientMax: 2,
      clientWindowMs: 60_000,
      globalMax: 100,
      globalWindowMs: 60_000,
      now: () => 1000,
    });

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: mockDelivery,
      rateLimit: limiter,
    });

    // Attacker-controlled consent values (both true)
    const payload = createValidPayload();

    // Multiple requests with valid consents
    const responses = [];
    for (let i = 0; i < 5; i++) {
      responses.push(
        await handler(
          new Request("https://example.com/send", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "cf-connecting-ip": "192.168.1.1",
            },
            body: JSON.stringify(payload),
          })
        )
      );
    }

    const successful = responses.filter((r) => r.status === 200);
    const blocked = responses.filter((r) => r.status === 429);

    // Only 2 emails sent despite valid consents
    expect(emailsSent).toBe(2);
    expect(successful.length).toBe(2);
    expect(blocked.length).toBe(3);
  });
});

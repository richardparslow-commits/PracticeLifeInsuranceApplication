// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  createHandler,
  createRateLimiter,
  type EmailDelivery,
  type WorksheetEmail,
} from "../supabase/functions/send-practice-application/handler.ts";
import sample from "./fixtures/email-sample";

describe("Debug handler", () => {
  it("should show what error we get", async () => {
    const mockDelivery: EmailDelivery = {
      configured: true,
      send: async (message: WorksheetEmail) => {
        return new Response(JSON.stringify({ id: "test-email-id" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    };

    const handler = createHandler({
      env: (key: string) => {
        if (key === "ALLOWED_ORIGINS") return "https://example.com";
        return undefined;
      },
      fetch: globalThis.fetch,
      emailDelivery: mockDelivery,
      rateLimit: createRateLimiter(),
    });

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

    const req = new Request("https://example.com/send", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "cf-connecting-ip": "192.168.1.1",
      },
      body: JSON.stringify({ application: payload }),
    });

    const res = await handler(req);
    const body = await res.json();
    
    console.log("Status:", res.status);
    console.log("Body:", JSON.stringify(body, null, 2));
    
    expect(res.status).toBe(200);
  });
});

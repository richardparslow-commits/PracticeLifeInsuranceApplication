import {
  practiceApplicationSubmitSchema,
  canTransmit,
} from "../_shared/practiceApplication.schema.ts";
import { prepareApplication } from "../_shared/prepareApplication.ts";
import {
  formatApplicationEmail,
  preserveEmailDisclosures,
  type ApplicationInput,
} from "../_shared/formatApplicationEmail.ts";
export type WorksheetEmail = { to: string[]; subject: string; text: string; html: string };
export type EmailDelivery = {
  configured: boolean;
  send: (message: WorksheetEmail) => Promise<Response>;
};
type Dependencies = {
  env: (key: string) => string | undefined;
  fetch: typeof fetch;
  now?: () => Date;
  emailDelivery?: EmailDelivery;
  /** Admission control for outbound email; a built-in limiter is used when omitted. */
  rateLimit?: RateLimiter;
};
export type RateLimiter = (clientKey: string | null) => { allowed: boolean; retryAfterSeconds: number };
const LIMIT = 250_000;
const MAX_TRACKED_CLIENTS = 10_000;

/**
 * Fixed-window limiter enforcing a per-client ceiling (when a client address is
 * known) and an unconditional global ceiling, so that anonymous callers cannot
 * flood the fixed recipient or exhaust the email provider quota.
 */
export function createRateLimiter(options?: {
  clientMax?: number;
  clientWindowMs?: number;
  globalMax?: number;
  globalWindowMs?: number;
  now?: () => number;
}): RateLimiter {
  const clientMax = options?.clientMax ?? 5;
  const clientWindowMs = options?.clientWindowMs ?? 10 * 60_000;
  const globalMax = options?.globalMax ?? 120;
  const globalWindowMs = options?.globalWindowMs ?? 60 * 60_000;
  const clock = options?.now ?? Date.now;
  const clients = new Map<string, { start: number; count: number }>();
  let global = { start: clock(), count: 0 };
  return (clientKey) => {
    const now = clock();
    if (now - global.start >= globalWindowMs) global = { start: now, count: 0 };
    if (global.count >= globalMax)
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((global.start + globalWindowMs - now) / 1000)),
      };
    if (clientKey) {
      let entry = clients.get(clientKey);
      if (!entry || now - entry.start >= clientWindowMs) {
        if (!entry && clients.size >= MAX_TRACKED_CLIENTS) {
          for (const [key, value] of clients)
            if (now - value.start >= clientWindowMs) clients.delete(key);
          // Still saturated: fail closed rather than grow without bound.
          if (clients.size >= MAX_TRACKED_CLIENTS)
            return { allowed: false, retryAfterSeconds: Math.ceil(clientWindowMs / 1000) };
        }
        entry = { start: now, count: 0 };
        clients.set(clientKey, entry);
      }
      if (entry.count >= clientMax)
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((entry.start + clientWindowMs - now) / 1000)),
        };
      entry.count++;
    }
    global.count++;
    return { allowed: true, retryAfterSeconds: 0 };
  };
}

function clientAddress(req: Request): string | null {
  const value =
    req.headers.get("cf-connecting-ip") ??
    req.headers.get("x-real-ip") ??
    req.headers.get("x-forwarded-for")?.split(",")[0];
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, 64) : null;
}

export function createHandler(deps: Dependencies) {
  const rateLimit = deps.rateLimit ?? createRateLimiter();
  return async (req: Request): Promise<Response> => {
    const origin = req.headers.get("origin");
    const allowed = (
      deps.env("ALLOWED_ORIGINS") ??
      "https://lifeinsurancebrokeradvocate.com,https://www.lifeinsurancebrokeradvocate.com"
    )
      .split(",")
      .map((s) => s.trim());
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      Vary: "Origin",
      "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    };
    if (origin && allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers });
    if (origin && !allowed.includes(origin)) return reply(403, { error: "Origin not allowed" });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (req.method !== "POST") return reply(405, { error: "Method not allowed" });
    if (!req.headers.get("content-type")?.includes("application/json"))
      return reply(415, { error: "JSON required" });
    if (Number(req.headers.get("content-length") ?? 0) > LIMIT)
      return reply(413, { error: "Request too large" });
    let payload: unknown;
    try {
      const reader = req.body?.getReader();
      if (!reader) return reply(400, { error: "Request body required" });
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > LIMIT) {
          await reader.cancel();
          return reply(413, { error: "Request too large" });
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let position = 0;
      for (const c of chunks) {
        bytes.set(c, position);
        position += c.length;
      }
      payload = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return reply(400, { error: "Invalid JSON" });
    }
    const app = (payload as { application?: ApplicationInput } | null)?.application;
    // Strict booleans as well as the supplied helper prevent truthy strings bypassing consent.
    if (
      app?.consents?.consent_contact !== true ||
      app?.consents?.consent_disclaimer !== true ||
      !canTransmit(app.consents)
    )
      return reply(400, { error: "Both consents are required" });
    let result;
    try {
      result = practiceApplicationSubmitSchema.safeParse(prepareApplication(app));
    } catch {
      return reply(400, { error: "Invalid application" });
    }
    if (!result.success)
      return reply(400, {
        error: "Application validation failed",
        issues: result.error.issues.map((i) => ({
          path: i.path,
          message: i.message,
        })),
      });
    const apiKey = deps.env("RESEND_API_KEY");
    const from = deps.env("RESEND_FROM");
    const delivery = deps.emailDelivery;
    if (delivery ? !delivery.configured : !apiKey || !from)
      return reply(503, { error: "Email delivery is not configured" });
    // Mandatory admission control immediately before the external email side effect.
    const admission = rateLimit(clientAddress(req));
    if (!admission.allowed) {
      headers["Retry-After"] = String(admission.retryAfterSeconds);
      return reply(429, { error: "Too many submissions; please try again later" });
    }
    const submittedAt = (deps.now?.() ?? new Date()).toISOString();
    let formatted;
    try {
      formatted = formatApplicationEmail(preserveEmailDisclosures(result.data, app), submittedAt);
    } catch {
      return reply(400, { error: "Invalid disclosed application details" });
    }
    // No database, storage, console logging, or echoing PHI in errors.
    try {
      const message: WorksheetEmail = {
        to: ["richardparslow@lifepolicypilot.blog"],
        subject: formatted.subject,
        text: formatted.text,
        html: formatted.html,
      };
      const response = delivery
        ? await delivery.send(message)
        : await deps.fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ from, ...message }),
            signal: AbortSignal.timeout(20000),
          });
      if (!response.ok) return reply(502, { error: "Email service did not accept delivery" });
      const receipt = await response.json();
      if (typeof receipt?.id !== "string" || !receipt.id.trim())
        return reply(502, { error: "Email acceptance was not confirmed" });
      return reply(200, { ok: true });
    } catch {
      return reply(502, { error: "Email delivery could not be confirmed" });
    }
  };
}

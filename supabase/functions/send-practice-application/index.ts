import { createHandler, createRateLimiter } from './handler.ts';
Deno.serve(
  createHandler({
    env: key => Deno.env.get(key),
    fetch: globalThis.fetch,
    rateLimit: createRateLimiter(),
  }),
);

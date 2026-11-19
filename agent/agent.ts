import { defineAgent } from "eve";

export default defineAgent({
  model: "openai/gpt-5.4-mini",
  reasoning: "low",
  modelOptions: { providerOptions: { gateway: { zeroDataRetention: true } } },
  defaultTools: false,
  tool: false,
  limits: {
    sessionTimeoutMs: 5 * 60 * 1000,
    sessionUsage: ({ window }) =>
      window.inputTokens - window.cacheReadTokens >= 20_000 ||
      window.outputTokens >= 6_000 ||
      (window.costUsd ?? 0) >= 0.08,
  },
  experimental: {
    workflow: { retention: 0 },
  },
});

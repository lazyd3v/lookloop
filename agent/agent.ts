import { defineAgent } from "eve";

export default defineAgent({
  model: "openai/gpt-6-luna",
  reasoning: "high",
  modelOptions: {
    providerOptions: {
      gateway: { zeroDataRetention: true },
      // OpenAI returns no reasoning text unless asked for a summary; the chat
      // shows it live as "Thinking".
      openai: { reasoningSummary: "detailed" },
    },
  },
  // The editor only needs its own media tools: no shell, files, or web access.
  defaultTools: false,
  tool: false,
  limits: {
    // One session per studio project; it continues the edit across visits.
    sessionTimeoutMs: 30 * 24 * 60 * 60 * 1000,
  },
});

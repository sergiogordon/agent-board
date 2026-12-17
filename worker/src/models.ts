export const native = {
  codex: ["gpt-6-sol","gpt-6-astra","gpt-6-codex"],
  gemini: ["gemini-3.5-flash","gemini-3.1-pro-preview"],
  claude: ["sonnet","opus","haiku","opus[1m]","claude-sonnet-5-5"],
  deepseek: [] as string[],
};
export const paid = ["anthropic/claude-sonnet-4.6","anthropic/claude-opus-5-5"];
export const gateway = [...paid,"google/gemini-4-pro","google/gemini-4-neon","openai/gpt-6-astra","deepseek/deepseek-v4.1-flash-1017"];

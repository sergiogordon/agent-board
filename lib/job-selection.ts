/** Build the message sent by the composer when its per-job selectors are used. */
export function selectedJobText(handle: string, ask: string, agent: string, lane: string, model: string): string {
  return [`@${handle} ${ask}`, agent === "claude" && `Claude lane: ${lane}`, model && `${agent} model: ${model}`].filter(Boolean).join("\n");
}

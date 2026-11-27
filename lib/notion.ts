import { type MemoryConfig, NOTION_VERSION, retryable, retryDelay } from "@/lib/memory";

/**
 * One POST to Notion's API, repeated up to three more times on a rate limit or a Notion error. The token goes only in
 * the header here, never into an error, a log or a sandbox.
 */
export async function notion<T = { results?: unknown[] }>(config: MemoryConfig, path: string, body: unknown, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(`https://api.notion.com/v1${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${config.token}`, "notion-version": NOTION_VERSION, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (response.ok) return (await response.json()) as T;
    if (!retryable(response.status) || attempt >= attempts) throw new Error(`Notion answered ${response.status} to ${path.split("/").slice(0, 3).join("/")}.`);
    await new Promise((resolve) => setTimeout(resolve, retryDelay(response.headers.get("retry-after"), attempt)));
  }
}

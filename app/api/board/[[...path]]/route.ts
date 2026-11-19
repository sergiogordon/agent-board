import { hub } from "@/lib/board";

// The board's own door into this app: Vercel's API calls it to wake the watchers.
export const GET = hub.fetch;
export const POST = hub.fetch;

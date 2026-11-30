/**
 * One-tap approval links, and the owner's passkey that makes a tap count. Dependency-free (Node's crypto only), so the
 * routes and the tests share it.
 *
 * A link names one agent request and is signed by this site, so it can be handed to the owner through Chief Of Staff
 * (or any other messenger) without letting the messenger change what it approves. The link alone can't approve:
 * whoever holds it, Chief Of Staff included, could open it. What approves is the owner's passkey on their own device
 * (Face ID, Touch ID or a security key), checked here against the public key in `APPROVAL_PASSKEY`. A link can reject
 * without the passkey, as Chief Of Staff already can.
 */
import { createHash, createHmac, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { type BranchOp, defaultLevel, type Level } from "./approval.ts";

/** How long a link works. Chief Of Staff can ask for a fresh one any time the request is still open. */
export const LINK_HOURS = 2;

/** Secrets shorter than this are refused, so a placeholder can't sign links. */
const MIN_SECRET = 32;

export type LinkPayload = { id: string; thread: string; scope: string; exp: number };

/** What an approval would grant: the plan, where, and how far. */
export type Scope = { plan: string; repo: string; project: string; level?: Level; branch?: string; op?: BranchOp };

const b64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();
const hmac = (secret: string, text: string) => createHmac("sha256", secret).update(text).digest();

/**
 * A fingerprint of everything an approval would grant (plan, repository, project and level), so a link or a passkey
 * signature stops working if any of them changes after the owner saw it.
 */
export function scopeHash(scope: Scope): string {
  const level = scope.level ?? defaultLevel(scope);
  // The branch joins the fingerprint only when named, so links made for requests without one keep working.
  const parts = scope.branch ? [scope.plan, scope.repo, scope.project, level, scope.branch, ...(scope.op ? [scope.op] : [])] : [scope.plan, scope.repo, scope.project, level];
  return b64url(sha256(JSON.stringify(parts))).slice(0, 22);
}

export function usableSecret(secret: string | undefined): string | null {
  const trimmed = (secret ?? "").trim();
  return trimmed.length >= MIN_SECRET ? trimmed : null;
}

/** A signed token for one request: `<payload>.<signature>`, both base64url. */
export function signLink(request: Scope & { id: string; thread: string; expiresAt?: string }, secret: string, now = Date.now()): string {
  const cap = request.expiresAt ? Date.parse(request.expiresAt) : Infinity;
  const exp = Math.floor(Math.min(now + LINK_HOURS * 3_600_000, cap) / 1000);
  const payload = b64url(JSON.stringify({ id: request.id, thread: request.thread, scope: scopeHash(request), exp }));
  return `${payload}.${b64url(hmac(secret, `link\n${payload}`))}`;
}

/** The request a token names, or why it can't be used. Checks the signature and the expiry, not the scope. */
export function readLink(token: unknown, secret: string, now = Date.now()): { link: LinkPayload } | { problem: "invalid" | "expired" } {
  if (typeof token !== "string" || token.length > 1024) return { problem: "invalid" };
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return { problem: "invalid" };
  const expected = hmac(secret, `link\n${payload}`);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { problem: "invalid" };
  try {
    const link = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as LinkPayload;
    if (typeof link.id !== "string" || typeof link.thread !== "string" || typeof link.scope !== "string" || typeof link.exp !== "number") return { problem: "invalid" };
    return now / 1000 > link.exp ? { problem: "expired" } : { link };
  } catch {
    return { problem: "invalid" };
  }
}

/** The address to send the owner to. */
export function linkUrl(origin: string, token: string): string {
  return `${origin.replace(/\/$/, "")}/approve/${token}`;
}

/**
 * The challenge the passkey signs for one approval. Derived from this site's secret and what's being approved, so it
 * needs no storage, and a signature made for one request or link can't be used for another.
 */
export function challengeFor(secret: string, purpose: string): Buffer {
  return hmac(secret, `challenge\n${purpose}`);
}

/** What the Review button's passkey signs for one request: the answer, and exactly what the owner chose to grant. */
export function reviewPurpose(id: string, choice: Scope): string {
  return `review:${id}:${scopeHash(choice)}`;
}

/** One registered passkey: its credential id and public key (SPKI), both base64url. */
export type Passkey = { id: string; key: string };

/** `APPROVAL_PASSKEY`: one or more `<credential id>.<public key>` pairs, separated by commas. Bad entries are skipped. */
export function readPasskeys(value: string | undefined): Passkey[] {
  return (value ?? "")
    .split(",")
    .map((each) => each.trim().split("."))
    .filter((parts) => parts.length === 2 && /^[A-Za-z0-9_-]{16,}$/.test(parts[0]) && /^[A-Za-z0-9_-]{40,}$/.test(parts[1]))
    .map(([id, key]) => ({ id, key }));
}

/** Where the passkey was made: the site's own host, such as bots.example.com. Its origin is `https://` + this. */
export function passkeyHost(env: Record<string, string | undefined>): string | null {
  const host = (env.APPROVAL_PASSKEY_HOST ?? env.VERCEL_PROJECT_PRODUCTION_URL ?? "").trim().replace(/^https:\/\//, "").replace(/\/.*$/, "");
  return /^[a-z0-9.-]+$/i.test(host) ? host.toLowerCase() : null;
}

/** What the browser sends back from `navigator.credentials.get`, each part base64url. */
export type Assertion = { id: string; authenticatorData: string; clientDataJSON: string; signature: string };

export function readAssertion(value: unknown): Assertion | null {
  if (!value || typeof value !== "object") return null;
  const { id, authenticatorData, clientDataJSON, signature } = value as Record<string, unknown>;
  const ok = (part: unknown) => typeof part === "string" && part.length > 0 && part.length < 8192 && /^[A-Za-z0-9_-]+$/.test(part);
  return ok(id) && ok(authenticatorData) && ok(clientDataJSON) && ok(signature) ? ({ id, authenticatorData, clientDataJSON, signature } as Assertion) : null;
}

/**
 * Whether the owner's passkey signed this challenge, on this site, with the person present and verified (Face ID,
 * fingerprint or PIN on the device). Follows the WebAuthn assertion checks; there's no stored counter, because each
 * challenge only ever approves one request, once.
 */
export function verifyAssertion(assertion: Assertion, input: { passkeys: Passkey[]; host: string; challenge: Buffer }): boolean {
  try {
    const passkey = input.passkeys.find((each) => each.id === assertion.id);
    if (!passkey) return false;
    const clientRaw = Buffer.from(assertion.clientDataJSON, "base64url");
    const client = JSON.parse(clientRaw.toString("utf8")) as { type?: string; challenge?: string; origin?: string; crossOrigin?: boolean };
    if (client.type !== "webauthn.get" || client.crossOrigin === true) return false;
    if (client.challenge !== b64url(input.challenge) || client.origin !== `https://${input.host}`) return false;
    const auth = Buffer.from(assertion.authenticatorData, "base64url");
    if (auth.length < 37 || !auth.subarray(0, 32).equals(sha256(input.host))) return false;
    const flags = auth[32];
    if (!(flags & 0x01) || !(flags & 0x04)) return false;
    const key = createPublicKey({ key: Buffer.from(passkey.key, "base64url"), format: "der", type: "spki" });
    const signed = Buffer.concat([auth, sha256(clientRaw)]);
    const algorithm = key.asymmetricKeyType === "ed25519" ? null : "sha256";
    return verify(algorithm, signed, key, Buffer.from(assertion.signature, "base64url"));
  } catch {
    return false;
  }
}

/** Links and passkey checks are on only when both the signing secret and a passkey are set. */
export function linkSetup(env: Record<string, string | undefined>): { secret: string; passkeys: Passkey[]; host: string } | null {
  const secret = usableSecret(env.APPROVAL_LINK_SECRET);
  const passkeys = readPasskeys(env.APPROVAL_PASSKEY);
  const host = passkeyHost(env);
  return secret && passkeys.length && host ? { secret, passkeys, host } : null;
}

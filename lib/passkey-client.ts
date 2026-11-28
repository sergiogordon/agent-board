/**
 * The browser side of the owner's passkey: making one (once, on the setup page) and signing an approval with it.
 * Uses WebAuthn directly, so nothing is installed. Parts travel as base64url, as lib/approval-link.ts reads them.
 */

const toB64url = (buffer: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const fromB64url = (text: string) => {
  const plain = atob(text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "="));
  return Uint8Array.from(plain, (char) => char.charCodeAt(0));
};

export type PasskeyAsk = { challenge: string; host: string; credentials: string[] };

/** Asks the owner's device for their passkey (Face ID, Touch ID or a security key) and returns what it signed. */
export async function signWithPasskey(ask: PasskeyAsk) {
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: fromB64url(ask.challenge),
      rpId: ask.host,
      allowCredentials: ask.credentials.map((id) => ({ type: "public-key" as const, id: fromB64url(id) })),
      userVerification: "required",
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was used.");
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: toB64url(credential.rawId),
    authenticatorData: toB64url(response.authenticatorData),
    clientDataJSON: toB64url(response.clientDataJSON),
    signature: toB64url(response.signature),
  };
}

/** Makes a passkey for approving on this site, and returns the `APPROVAL_PASSKEY` value for it: its id and public key. */
export async function makePasskey(label: string): Promise<string> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { id: location.hostname, name: "Agent board approvals" },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: label, displayName: label },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -8 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      attestation: "none",
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was made.");
  const key = (credential.response as AuthenticatorAttestationResponse).getPublicKey();
  if (!key) throw new Error("This browser can't share the passkey's public key. Try Safari or Chrome.");
  return `${toB64url(credential.rawId)}.${toB64url(key)}`;
}

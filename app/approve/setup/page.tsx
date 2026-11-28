import { PasskeySetup } from "@/components/link-approval";

/** Makes the owner's passkey for approving, once per device. */
export default function Setup() {
  return (
    <main className="mx-auto flex min-h-full max-w-md flex-col justify-center p-5">
      <PasskeySetup />
    </main>
  );
}

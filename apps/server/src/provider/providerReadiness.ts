import type { ServerProvider } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

/** The name this machine's user knows it by; macOS adds `.local` to it. */
export const machineName = HostProcess.Hostname.pipe(
  Effect.map(
    (hostname) => hostname.trim().replace(/\.local$/iu, "") || "this environment's machine",
  ),
);

export const missingCliMessage = (name: string, machine: string) =>
  `${name} is not installed on ${machine}, or Mem there cannot find it. Install it on ${machine}, or set its full path there in Settings → Providers → Binary path, then retry. Mem checks again by itself.`;

type Readiness = Pick<ServerProvider, "driver" | "displayName" | "enabled" | "installed" | "auth">;

const isMissing = (provider: Readiness) => provider.enabled && !provider.installed;

const isSignedOut = (provider: Readiness) =>
  provider.enabled && provider.auth.status === "unauthenticated";

/** Worth one fresh probe before acting on it: installing or signing in does not notify Mem. */
export const mayHaveRecovered = (provider: Readiness) =>
  isMissing(provider) || isSignedOut(provider);

/** Why a run here cannot start and what to do about it, or undefined when it can. */
export const unusableProviderMessage = (provider: Readiness, machine: string) => {
  const name = provider.displayName ?? provider.driver;
  if (isMissing(provider)) return missingCliMessage(name, machine);
  if (isSignedOut(provider)) {
    return `${name} is signed out on ${machine}. Sign in on ${machine} from Settings → Providers, then retry.`;
  }
  return undefined;
};

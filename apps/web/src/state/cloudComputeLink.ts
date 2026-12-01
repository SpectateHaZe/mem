import { toggleComputeEnvironmentId } from "@t3tools/client-runtime/cloud-mode";
import { linkRequestFailureMessage } from "@t3tools/client-runtime/link-request";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Result from "effect/Result";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { peerLinkEnvironment } from "./peerLinks";
import { mintPairingCodeOn } from "./peerPairingCode";
import { serverEnvironment } from "./server";

const failureMessage = (cause: unknown, fallback: string) =>
  cause instanceof Error && cause.message.trim() !== "" ? cause.message : fallback;

/**
 * Links this computer's environment to the Cloud VDS with full access and marks it as a compute
 * worker there. Resolves to null on success, or to a message for the user (null when interrupted).
 */
export async function linkThisComputerAsCompute(input: {
  readonly cloudEnvironmentId: EnvironmentId;
  readonly localEnvironmentId: EnvironmentId;
  readonly localLabel: string | null;
  readonly urls: ReadonlyArray<string>;
  readonly cloudComputeIds: ReadonlyArray<string>;
  readonly enableLinksOnLocal: boolean;
  readonly enableLinksOnCloud: boolean;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string | null }> {
  const [url, ...alternateUrls] = input.urls;
  if (url === undefined) {
    return {
      ok: false,
      message:
        "Enter this computer's reachable HTTPS or Tailscale address so your VDS can connect back to it.",
    };
  }
  const options = { label: "link this computer as compute", reportFailure: false };
  const enableLinks = (environmentId: EnvironmentId) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { linkedEnvironmentsEnabled: true } } },
      options,
    );
  if (input.enableLinksOnLocal) await enableLinks(input.localEnvironmentId);
  if (input.enableLinksOnCloud) await enableLinks(input.cloudEnvironmentId);

  const minted = await mintPairingCodeOn(input.localEnvironmentId, "full-access");
  if (Result.isFailure(minted)) {
    return { ok: false, message: linkRequestFailureMessage(minted.failure) };
  }

  const linked = await runAtomCommand(
    appAtomRegistry,
    peerLinkEnvironment.link,
    {
      environmentId: input.cloudEnvironmentId,
      input: {
        url,
        ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
        expectedEnvironmentId: input.localEnvironmentId,
        ...(input.localLabel ? { expectedLabel: input.localLabel } : {}),
        pairingCode: minted.success,
        access: "full-access",
      },
    },
    options,
  );
  if (linked._tag !== "Success") {
    return {
      ok: false,
      message: isAtomCommandInterrupted(linked)
        ? null
        : failureMessage(
            squashAtomCommandFailure(linked),
            "Could not link this computer to your VDS.",
          ),
    };
  }

  const updated = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    {
      environmentId: input.cloudEnvironmentId,
      input: {
        patch: {
          linkedEnvironmentsEnabled: true,
          computeEnvironmentIds: [
            ...toggleComputeEnvironmentId(input.cloudComputeIds, input.localEnvironmentId, true),
          ],
        },
      },
    },
    options,
  );
  if (updated._tag !== "Success") {
    return {
      ok: false,
      message: isAtomCommandInterrupted(updated)
        ? null
        : failureMessage(
            squashAtomCommandFailure(updated),
            "Linked, but could not mark as compute worker.",
          ),
    };
  }
  return { ok: true };
}

import { EnvironmentId, type OrchestrationMessageContext } from "@t3tools/contracts";
import type { CloudComputeTarget } from "@t3tools/provider-core/server/mcpSession";
import { formatOriginDeviceNote } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ServerSettings from "../serverSettings.ts";
import type * as PeerLinks from "./PeerLinks.ts";

/** The linked machines a cloud host offloads heavy work to, named by their links; undefined when none. */
export const readComputeTargets = Effect.fn("ComputeTargets.read")(function* (
  serverSettings: Option.Option<ServerSettings.ServerSettingsService["Service"]>,
  peerLinks: Option.Option<PeerLinks.PeerLinks["Service"]>,
) {
  if (Option.isNone(serverSettings)) return undefined;
  const settings = yield* serverSettings.value.getSettings.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (
    settings === undefined ||
    !settings.linkedEnvironmentsEnabled ||
    settings.computeEnvironmentIds.length === 0
  ) {
    return undefined;
  }
  const targets: Array<CloudComputeTarget> = [];
  for (const rawId of settings.computeEnvironmentIds) {
    const environmentId = EnvironmentId.make(rawId);
    const link = Option.isSome(peerLinks)
      ? yield* peerLinks.value.get(environmentId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    targets.push({ environmentId, label: link?.label ?? rawId });
  }
  return targets;
});

/** Tells the agent which compute machine the user typed this message on; other senders add nothing. */
export const withSenderDevice = (
  text: string,
  context: OrchestrationMessageContext | undefined,
  targets: ReadonlyArray<CloudComputeTarget> | undefined,
): string => {
  const origin = context?.origin;
  const target =
    origin === undefined
      ? undefined
      : targets?.find((entry) => entry.environmentId === origin.environmentId);
  // The client's label tells same-named machines apart, as "spec (macOS)" and "spec (Windows)".
  return target === undefined
    ? text
    : `${text}\n\n${formatOriginDeviceNote({ ...target, label: origin?.label ?? target.label })}`;
};

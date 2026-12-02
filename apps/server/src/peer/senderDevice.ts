import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestrationMessageContext,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type * as PeerLinks from "./PeerLinks.ts";

/**
 * Where a thread's screen tools act, from the client that sent its latest message. Only a cloud
 * host (one with compute machines) routes: anywhere else the tools act on this machine as before.
 */
export type SenderDevice =
  | { readonly kind: "here" }
  /** One of the user's computers this host links to. */
  | { readonly kind: "device"; readonly environmentId: EnvironmentId; readonly label: string }
  /** A computer the user typed on that this host has no link to. */
  | { readonly kind: "unlinked"; readonly environmentId: EnvironmentId; readonly label: string }
  /** Sent from the phone, a browser, an agent or a schedule: no computer to act on. */
  | { readonly kind: "no-computer" };

type Origin = NonNullable<OrchestrationMessageContext["origin"]>;

export const resolveSenderDevice = (input: {
  readonly isCloudHost: boolean;
  readonly hereEnvironmentId: EnvironmentId;
  readonly origin: Origin | undefined;
  readonly linkLabel: string | undefined;
}): SenderDevice => {
  if (!input.isCloudHost) return { kind: "here" };
  const origin = input.origin;
  if (origin === undefined) return { kind: "no-computer" };
  if (origin.environmentId === input.hereEnvironmentId) return { kind: "here" };
  const label = origin.label ?? input.linkLabel ?? origin.environmentId;
  return input.linkLabel === undefined
    ? { kind: "unlinked", environmentId: origin.environmentId, label }
    : { kind: "device", environmentId: origin.environmentId, label };
};

/** A delegated thread's messages come from its parent agent; follow them to the user's. */
const MAX_SENDER_HOPS = 4;

type Message = ProjectionRecords<"messages">["messages"][number];

/** The newest user message in a thread's latest run: its origin, or the thread that sent it. */
const latestUserMessage = Effect.fn("SenderDevice.latestUserMessage")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  const shell = yield* threads.getThreadShell(threadId);
  const runId = shell?.activeRunId ?? shell?.latestRunId ?? null;
  if (shell === null || shell === undefined || runId === null) return undefined;
  const { messages } = yield* threads.getProjectThreadRecords(
    { projectId: shell.projectId, threadId },
    ["messages"],
    { messageRunIds: [runId], messageRoles: ["user"] },
  );
  return messages.reduce<Message | undefined>(
    (newest, message) =>
      newest === undefined ||
      DateTime.toEpochMillis(message.createdAt) >= DateTime.toEpochMillis(newest.createdAt)
        ? message
        : newest,
    undefined,
  );
});

/** The origin of the newest user message in a thread's latest run, through delegating parents. */
const latestMessageOrigin = Effect.fn("SenderDevice.latestMessageOrigin")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  let current: ThreadId | undefined = threadId;
  for (let hop = 0; hop < MAX_SENDER_HOPS && current !== undefined; hop++) {
    const latest: Message | undefined = yield* latestUserMessage(threads, current);
    if (latest === undefined) return undefined;
    if (latest.context?.origin !== undefined) return latest.context.origin;
    current = latest.senderThreadId;
  }
  return undefined;
});

/** The device a calling thread's screen tools act on. Failures read as "act here" never do. */
export const senderDeviceFor = Effect.fn("SenderDevice.forThread")(function* (input: {
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly links: Option.Option<PeerLinks.PeerLinks["Service"]>;
  readonly hereEnvironmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const unreadable = () =>
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Mem couldn't tell which device the user is typing on. Try again.",
    });
  const settings = yield* input.settings.getSettings.pipe(Effect.mapError(unreadable));
  const isCloudHost = settings.computeEnvironmentIds.length > 0;
  if (!isCloudHost) return { kind: "here" } satisfies SenderDevice;
  const origin = yield* latestMessageOrigin(input.threads, input.threadId).pipe(
    Effect.mapError(unreadable),
  );
  const link =
    origin === undefined || Option.isNone(input.links)
      ? undefined
      : yield* input.links.value.get(origin.environmentId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
  return resolveSenderDevice({
    isCloudHost,
    hereEnvironmentId: input.hereEnvironmentId,
    origin,
    linkLabel: link?.label,
  });
});

/** Why a screen tool cannot act for this message, in words the agent can pass on. */
export const senderDeviceRefusal = (device: Exclude<SenderDevice, { kind: "here" | "device" }>) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      device.kind === "unlinked"
        ? `The user is typing on ${device.label}, which is not linked to this cloud host, so Mem cannot use its screen. Ask them to open Mem on ${device.label} in Cloud mode and leave "Let agents use this computer" on in Settings → Environments → Run mode. Nothing ran on this server.`
        : "The user's latest message did not come from one of their computers (it came from the phone, a browser, an agent or a schedule), so there is no screen to see or control. Mem cannot see or control a phone. Ask the user to send the request from their Mac or PC. Nothing ran on this server.",
  });

/** What `PeerMcpClient` says when the other machine did not answer at all. */
const UNANSWERED =
  /stopped answering|answered HTTP|refused to start an MCP session|did not answer/i;

/** A forwarded call that failed, named for the device so "offline" is never a mystery. */
export const onDevice = (label: string) => (error: OrchestratorMcpFailure) =>
  new OrchestratorMcpFailure({
    code: error.code,
    message: UNANSWERED.test(error.message)
      ? `${label} did not answer (${error.message}) It may be offline, asleep or have Mem closed. Nothing ran on this server; ask the user to open Mem on ${label}.`
      : `${label}: ${error.message}`,
  });

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type OrchestrationMessageContext,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ComputerUseActivity from "../computer/ComputerUseActivity.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { LINKED_SCREEN_OFF_MESSAGE } from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import { onDevice, resolveSenderDevice } from "./senderDevice.ts";

const HERE = EnvironmentId.make("environment-cloud");
const DESK = EnvironmentId.make("environment-desk");

describe("resolveSenderDevice", () => {
  const origin = { environmentId: DESK, label: "spec (macOS)" };
  it.each([
    {
      name: "acts here anywhere but a cloud host",
      input: { isCloudHost: false, origin, linkLabel: "spec" },
      expected: { kind: "here" },
    },
    {
      name: "acts on the linked computer the user typed on, by the client's label",
      input: { isCloudHost: true, origin, linkLabel: "spec" },
      expected: { kind: "device", environmentId: DESK, label: "spec (macOS)" },
    },
    {
      name: "falls back to the link's label for an older client",
      input: { isCloudHost: true, origin: { environmentId: DESK }, linkLabel: "spec" },
      expected: { kind: "device", environmentId: DESK, label: "spec" },
    },
    {
      name: "names a computer this host has no link to",
      input: { isCloudHost: true, origin, linkLabel: undefined },
      expected: { kind: "unlinked", environmentId: DESK, label: "spec (macOS)" },
    },
    {
      name: "has no computer for the phone, a browser or an agent",
      input: { isCloudHost: true, origin: undefined, linkLabel: undefined },
      expected: { kind: "no-computer" },
    },
    {
      name: "acts here for a desktop typing on the cloud host itself",
      input: { isCloudHost: true, origin: { environmentId: HERE }, linkLabel: undefined },
      expected: { kind: "here" },
    },
  ])("$name", ({ input, expected }) => {
    expect(resolveSenderDevice({ hereEnvironmentId: HERE, ...input })).toEqual(expected);
  });

  it("tells an offline device from one that refused", () => {
    const offline = onDevice("spec (Windows)")(
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The linked environment stopped answering.",
      }),
    );
    expect(offline.message).toContain("spec (Windows) did not answer");
    expect(offline.message).toContain("may be offline");
    const refused = onDevice("spec (Windows)")(
      new OrchestratorMcpFailure({ code: "capability_denied", message: LINKED_SCREEN_OFF_MESSAGE }),
    );
    expect(refused).toMatchObject({
      code: "capability_denied",
      message: `spec (Windows): ${LINKED_SCREEN_OFF_MESSAGE}`,
    });
  });
});

const cloud = descriptorOf(HERE, "mem-vds");
const desk = descriptorOf(DESK, "Desk");
const run = RunId.make("run:cloud");

/** The cloud host's threads, each named for where its latest message came from. */
const threadsByOrigin: Record<string, OrchestrationMessageContext["origin"]> = {
  "thread:from-desk": { environmentId: DESK, label: "Desk (macOS)" },
  "thread:from-unlinked": {
    environmentId: EnvironmentId.make("environment-stranger"),
    label: "spec (Windows)",
  },
  "thread:from-phone": undefined,
};

const layerCloudThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
  getThreadShell: (threadId) =>
    Effect.succeed(liveThreadShell(threadId, { runtimeMode: "full-access", activeRunId: run })),
  getProjectThreadRecords: ({ threadId }) =>
    Effect.succeed({
      thread: liveThreadShell(threadId),
      messages: [
        {
          id: `message:${threadId}`,
          threadId,
          runId: run,
          role: "user",
          text: "Take a screenshot",
          createdAt: DateTime.makeUnsafe(0),
          ...(threadsByOrigin[threadId] === undefined
            ? {}
            : { context: { version: 1, origin: threadsByOrigin[threadId], records: [] } }),
        },
      ],
    } as never),
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "sender-device-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "sender-device-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The user's computer: the real computer toolkit behind its real `/mcp` and OAuth. */
const serveDesk = Effect.gen(function* () {
  const settings = yield* Layer.build(ServerSettings.layerTest({ linkedDeviceAccess: true }));
  const peer = yield* servePeer(
    desk,
    McpHttpServer.layerComputerToolkit.pipe(
      Layer.provide(ComputerUseActivity.layer),
      // Calls from a link carry no thread here.
      Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
      Layer.provide(Layer.succeedContext(settings)),
    ),
  );
  return { ...peer, deskSettings: Context.get(settings, ServerSettings.ServerSettingsService) };
});

/** The cloud host: the computer toolkit with forwarding over its own links. */
const makeCloud = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(cloud).pipe(Layer.build);
  const here = yield* McpHttpServer.layerComputerToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(ComputerUseActivity.layer),
    Layer.provide(PeerForwarding.layer),
    Layer.provide(layerCloudThreads),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(NodeServices.layer),
    Layer.fresh,
    Layer.build,
  );
  const server = Context.get(here, McpServer.McpServer);
  const call = (thread: string, name: string, args: Record<string, unknown>) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: HERE,
        requestNamespace: `provider-session:${thread}`,
        thread: {
          threadId: ThreadId.make(thread),
          providerSessionId: `provider-session:${thread}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    settings: Context.get(linking, ServerSettings.ServerSettingsService),
    call,
  };
});

/** A tool's failure text: image tools send it plain, others as an encoded failure. */
const failureText = (result: McpSchema.CallToolResult) => {
  const part = result.content[0];
  if (result.isError !== true || part?.type !== "text") return undefined;
  try {
    return (JSON.parse(part.text) as { message?: string }).message ?? part.text;
  } catch {
    return part.text;
  }
};

it.effect("a cloud host's screen tools act on the computer the user typed on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeCloud;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const b = yield* serveDesk;
          yield* linkTo(a.links, b, "full-access");

          // Outside Cloud mode nothing is routed: this host's own desktop answers (none on Linux).
          const unrouted = yield* a.call("thread:from-desk", "computer_screenshot", {});
          expect(failureText(unrouted)).toBe(
            "Computer control only works on Windows and macOS hosts for now.",
          );

          yield* a.settings.updateSettings({ computeEnvironmentIds: [DESK] });

          // The desk ran it: consent passed there, and its own desktop check answered.
          const shot = yield* a.call("thread:from-desk", "computer_screenshot", {});
          expect(failureText(shot)).toBe(
            "Desk (macOS): Computer control only works on Windows and macOS hosts for now.",
          );

          yield* b.deskSettings.updateSettings({ linkedDeviceAccess: false });
          const refused = yield* a.call("thread:from-desk", "computer_act", {
            action: "click",
            x: 1,
            y: 1,
          });
          expect(failureText(refused)).toBe(`Desk (macOS): ${LINKED_SCREEN_OFF_MESSAGE}`);

          // Consent covers only links paired with full access: these tools skip approvals.
          yield* b.deskSettings.updateSettings({ linkedDeviceAccess: true });
          yield* linkTo(a.links, b, "auto");
          const narrow = yield* a.call("thread:from-desk", "computer_screenshot", {});
          expect(failureText(narrow)).toMatch(
            /^Desk \(macOS\): Only a link paired with full access/,
          );
        }).pipe(Effect.provide(NodeHttpServer.layerTest)),
      );

      // The desk's Mem has closed; the call names it rather than falling back to this host.
      const offline = yield* a.call("thread:from-desk", "computer_screenshot", {});
      expect(failureText(offline)).toMatch(/^Desk \(macOS\) did not answer .*may be offline/);

      const unlinked = yield* a.call("thread:from-unlinked", "computer_screenshot", {});
      expect(failureText(unlinked)).toMatch(
        /^The user is typing on spec \(Windows\), which is not linked to this cloud host/,
      );

      const phone = yield* a.call("thread:from-phone", "computer_act", {
        action: "key",
        text: "a",
      });
      expect(failureText(phone)).toMatch(/Mem cannot see or control a phone/);
    }),
  ),
);

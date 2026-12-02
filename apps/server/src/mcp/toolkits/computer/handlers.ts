import type { ComputerActInput, ComputerScreenshotInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type { Tool } from "effect/ai";

import { computerUseRefusal } from "../../../computer/computerScripts.ts";
import * as ComputerUseActivity from "../../../computer/ComputerUseActivity.ts";
import { captureScreen, desktopFailure as failure, performAct } from "../../../computer/desktop.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import {
  onDevice,
  type SenderDevice,
  senderDeviceFor,
  senderDeviceRefusal,
} from "../../../peer/senderDevice.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import {
  ComputerActTool,
  ComputerActToolkit,
  ComputerScreenshotTool,
  ComputerScreenshotToolkit,
} from "./tools.ts";

/** Who is using this screen. `usesScreen` has already admitted a linked caller. */
const screenCaller = Effect.fn("ComputerToolkit.screenCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return scope.client === undefined
      ? undefined
      : ({ linkSessionId: scope.client.sessionId } satisfies ComputerUseActivity.ScreenCaller);
  }
  // These tools skip the provider's approval prompts, so a supervised thread may not use them.
  const { limits, caller } = yield* loadCaller();
  if (limits.runtimeMode !== "full-access") {
    return yield* failure("Only full-access threads may use the desktop.", "capability_denied");
  }
  return caller === undefined
    ? undefined
    : ({
        threadId: caller.id,
        projectId: caller.projectId,
      } satisfies ComputerUseActivity.ScreenCaller);
});

/** Where a thread's call goes: on a cloud host, the computer the user typed the request on. */
const senderDevice = Effect.fn("ComputerToolkit.senderDevice")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) return { kind: "here" } satisfies SenderDevice;
  return yield* senderDeviceFor({
    threads: yield* ThreadManagement.ThreadManagementService,
    settings: yield* ServerSettings.ServerSettingsService,
    links: yield* Effect.serviceOption(PeerLinks.PeerLinks),
    hereEnvironmentId: scope.environmentId,
    threadId: scope.thread.threadId,
  });
});

/** Runs the same tool on the user's computer, whose own consent and settings then apply. */
const onSenderDevice = Effect.fn("ComputerToolkit.onSenderDevice")(function* <T extends Tool.Any>(
  tool: T,
  device: Extract<SenderDevice, { kind: "device" }>,
  params: Tool.Parameters<T>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  return yield* forwarding
    .call(scope, tool, device.environmentId, params)
    .pipe(Effect.mapError(onDevice(device.label)));
});

const requireDesktop = Effect.fn("ComputerToolkit.requireDesktop")(function* (acting: boolean) {
  const { computerUseMode } = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(() => failure("Couldn't read Mem's settings.", "orchestration_error")),
  );
  const refusal = computerUseRefusal(computerUseMode, yield* HostProcess.Platform, acting);
  if (refusal !== undefined) return yield* failure(refusal, "capability_denied");
});

const computer_screenshot = McpToolAccess.usesScreen(
  false,
  (input: typeof ComputerScreenshotInput.Type) =>
    Effect.gen(function* () {
      const caller = yield* screenCaller();
      const device = yield* senderDevice();
      if (device.kind === "device")
        return yield* onSenderDevice(ComputerScreenshotTool, device, input);
      if (device.kind !== "here") return yield* senderDeviceRefusal(device);
      yield* requireDesktop(false);
      const activity = yield* ComputerUseActivity.ComputerUseActivity;
      const screenshot = yield* captureScreen;
      yield* activity.screenshot(caller, screenshot);
      return { screenshot: { mimeType: "image/png" as const, ...screenshot } };
    }),
);

const computer_act = McpToolAccess.usesScreen(true, (input: ComputerActInput) =>
  Effect.gen(function* () {
    const caller = yield* screenCaller();
    const device = yield* senderDevice();
    if (device.kind === "device") return yield* onSenderDevice(ComputerActTool, device, input);
    if (device.kind !== "here") return yield* senderDeviceRefusal(device);
    yield* requireDesktop(true);
    const activity = yield* ComputerUseActivity.ComputerUseActivity;
    if (caller !== undefined && (yield* activity.stoppedRecently(caller))) {
      return yield* failure(
        "The user pressed Esc to stop you using the computer. Stop and wait for their next message.",
        "capability_denied",
      );
    }
    // Shown before the action runs, so the glow and marker lead the real cursor.
    yield* activity.act(caller, input);
    return yield* performAct(input);
  }),
);

export const layerScreenshot = McpToolAccess.toLayer(ComputerScreenshotToolkit, {
  computer_screenshot,
});
export const layerAct = McpToolAccess.toLayer(ComputerActToolkit, { computer_act });

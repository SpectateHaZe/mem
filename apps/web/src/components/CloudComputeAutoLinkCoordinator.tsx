import { useAtomValue } from "@effect/atom-react";
import {
  deviceLabel,
  resolveComputeAutoLinkStep,
  resolveLocalComputeWorkerState,
} from "@t3tools/client-runtime/cloud-mode";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { linkThisComputerAsCompute } from "~/state/cloudComputeLink";
import { useCloudEnvironmentId, useIsCloudMode } from "~/state/cloudMode";
import { useEnvironments, usePrimaryEnvironment } from "~/state/environments";
import { peerLinkEnvironment, useLinkableMachines } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { stackedThreadToast, toastManager } from "./ui/toast";

const settledKey = (cloudId: EnvironmentId, localId: EnvironmentId) =>
  `mem.cloudComputeAutoLink.${cloudId}.${localId}`;

// Once this computer has been linked, the user owns the link: unlinking it later must stick.
function readSettled(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeSettled(key: string): void {
  try {
    window.localStorage.setItem(key, "1");
  } catch {
    // Storage blocked: the next launch checks the VDS's links again, which is harmless.
  }
}

/** In Cloud mode, links the computer running this client to the VDS as its compute worker. */
export function CloudComputeAutoLinkCoordinator() {
  const isCloudMode = useIsCloudMode();
  const cloudEnvironmentId = useCloudEnvironmentId();
  const primaryEnvironment = usePrimaryEnvironment();
  const localEnvironmentId = primaryEnvironment?.environmentId ?? null;
  if (
    !isCloudMode ||
    cloudEnvironmentId === null ||
    localEnvironmentId === null ||
    localEnvironmentId === cloudEnvironmentId
  ) {
    return null;
  }
  return (
    <>
      <AutoLink
        key={`${cloudEnvironmentId}:${localEnvironmentId}`}
        cloudEnvironmentId={cloudEnvironmentId}
        localEnvironmentId={localEnvironmentId}
      />
      <DeviceAccessDefault
        key={`device:${cloudEnvironmentId}:${localEnvironmentId}`}
        cloudEnvironmentId={cloudEnvironmentId}
        localEnvironmentId={localEnvironmentId}
      />
    </>
  );
}

const deviceAccessKey = (cloudId: EnvironmentId, localId: EnvironmentId) =>
  `mem.cloudDeviceAccess.${cloudId}.${localId}`;

/**
 * Cloud mode lets the VDS's agents use the screen of the computer you type on. That is on by
 * default for each of your computers, once: turning it off later in Settings sticks.
 */
function DeviceAccessDefault({
  cloudEnvironmentId,
  localEnvironmentId,
}: {
  readonly cloudEnvironmentId: EnvironmentId;
  readonly localEnvironmentId: EnvironmentId;
}) {
  const { environments } = useEnvironments();
  const cloud = environments.find((entry) => entry.environmentId === cloudEnvironmentId);
  const local = environments.find((entry) => entry.environmentId === localEnvironmentId);
  const canWriteLocalSettings = useEnvironmentScope(localEnvironmentId, AuthSettingsWriteScope);
  const startedRef = useRef(false);
  const platform = local?.serverConfig?.environment.platform.os ?? null;
  const ready =
    canWriteLocalSettings &&
    local?.connection.phase === "connected" &&
    local.serverConfig !== null &&
    (platform === "darwin" || platform === "windows") &&
    !readSettled(deviceAccessKey(cloudEnvironmentId, localEnvironmentId));
  const alreadyOn = local?.serverConfig?.settings.linkedDeviceAccess === true;

  const turnOn = useEffectEvent(() => {
    if (startedRef.current || local === undefined) return;
    startedRef.current = true;
    const key = deviceAccessKey(cloudEnvironmentId, localEnvironmentId);
    if (alreadyOn) {
      writeSettled(key);
      return;
    }
    const name = deviceLabel(local.label, platform);
    const cloudLabel = cloud?.label ?? "your VDS";
    const setAccess = (linkedDeviceAccess: boolean) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId: localEnvironmentId, input: { patch: { linkedDeviceAccess } } },
        { label: "default cloud device access", reportFailure: false },
      );
    void setAccess(true).then((result) => {
      if (result._tag !== "Success") return;
      writeSettled(key);
      const id = toastManager.add(
        stackedThreadToast({
          type: "info",
          title: `Agents on ${cloudLabel} can use ${name}`,
          description:
            "When you message from this computer, screen tools act here instead of on the server. Press Esc to stop one. Change it in Settings → Environments → Run mode.",
          actionProps: {
            children: "Turn off",
            onClick: () => {
              toastManager.close(id);
              void setAccess(false);
            },
          },
        }),
      );
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes this computer's server setting, an outside system, once it reports in
  useEffect(() => {
    if (ready) turnOn();
  }, [ready]);
  return null;
}

function AutoLink({
  cloudEnvironmentId,
  localEnvironmentId,
}: {
  readonly cloudEnvironmentId: EnvironmentId;
  readonly localEnvironmentId: EnvironmentId;
}) {
  const { environments } = useEnvironments();
  const cloud = environments.find((entry) => entry.environmentId === cloudEnvironmentId);
  const local = environments.find((entry) => entry.environmentId === localEnvironmentId);
  const canReadCloudLinks = useEnvironmentScope(cloudEnvironmentId, AuthAccessReadScope);
  const canWriteCloudSettings = useEnvironmentScope(cloudEnvironmentId, AuthSettingsWriteScope);
  const canWriteLocalSettings = useEnvironmentScope(localEnvironmentId, AuthSettingsWriteScope);
  const canMintOnLocal = useEnvironmentScope(localEnvironmentId, AuthAccessWriteScope);
  const canLinkOnCloud = useAtomValue(peerLinkEnvironment.link.permissionAtom(cloudEnvironmentId));
  const settled = readSettled(settledKey(cloudEnvironmentId, localEnvironmentId));
  const allowed =
    !settled && canReadCloudLinks && canLinkOnCloud && canWriteCloudSettings && canMintOnLocal;
  const linksQuery = useEnvironmentQuery(
    allowed ? peerLinkEnvironment.list({ environmentId: cloudEnvironmentId, input: {} }) : null,
  );
  const linkable = useLinkableMachines(cloudEnvironmentId, allowed);
  const startedRef = useRef(false);

  const ready =
    allowed &&
    linksQuery.data !== undefined &&
    cloud?.connection.phase === "connected" &&
    cloud.serverConfig !== null &&
    local?.connection.phase === "connected" &&
    local.serverConfig !== null;

  const step = ready
    ? resolveComputeAutoLinkStep({
        workerState: resolveLocalComputeWorkerState({
          cloudEnvironmentId,
          localEnvironmentId,
          vdsLinks: linksQuery.data?.links ?? [],
          computeEnvironmentIds: cloud.serverConfig?.settings.computeEnvironmentIds ?? [],
        }),
        localUrls: linkable.find((entry) => entry.environmentId === localEnvironmentId)?.urls ?? [],
      })
    : null;

  const runStep = useEffectEvent(() => {
    if (step === null || startedRef.current) return;
    startedRef.current = true;
    const key = settledKey(cloudEnvironmentId, localEnvironmentId);
    if (step.kind === "done") {
      writeSettled(key);
      return;
    }
    if (step.kind === "needs-address") {
      void offerReachability(cloud?.label ?? "your VDS");
      return;
    }
    void linkThisComputerAsCompute({
      cloudEnvironmentId,
      localEnvironmentId,
      localLabel: local?.label ?? null,
      urls: step.urls,
      cloudComputeIds: cloud?.serverConfig?.settings.computeEnvironmentIds ?? [],
      enableLinksOnLocal:
        local?.serverConfig?.settings.linkedEnvironmentsEnabled !== true && canWriteLocalSettings,
      enableLinksOnCloud: cloud?.serverConfig?.settings.linkedEnvironmentsEnabled !== true,
    }).then((result) => {
      if (result.ok) {
        writeSettled(key);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: `${local?.label ?? "This computer"} is linked to ${cloud?.label ?? "your VDS"}`,
            description:
              "Agents there can now run heavy work on this computer. Change it in Settings → Environments → Run mode.",
          }),
        );
      } else if (result.message !== null) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not link this computer to your VDS",
            description: result.message,
          }),
        );
      }
    });
  });
  const stepKind = step?.kind ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- links this machine on the VDS, an outside system, once both environments have reported in
  useEffect(() => {
    if (stepKind !== null) runStep();
  }, [stepKind]);

  return null;
}

/** The VDS can only call back over an address it can reach; on desktop, Tailscale HTTPS is one click. */
async function offerReachability(cloudLabel: string) {
  const bridge = window.desktopBridge;
  if (bridge === undefined) return;
  const exposure = await bridge.getServerExposureState().catch(() => null);
  if (exposure === null) return;
  if (exposure.tailscaleServeEnabled) {
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: `${cloudLabel} can't reach this computer yet`,
        description:
          "Check that Tailscale is running and signed in to the same account, or enter an address in Settings → Environments → Run mode.",
      }),
    );
    return;
  }
  const id = toastManager.add({
    type: "info",
    title: `Link this computer to ${cloudLabel}`,
    description:
      "Share Mem on your tailnet with Tailscale HTTPS so agents on your VDS can run work here. Mem restarts once.",
    actionProps: {
      children: "Use Tailscale",
      onClick: () => {
        toastManager.close(id);
        void bridge.setTailscaleServeEnabled({ enabled: true }).catch((cause: unknown) =>
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not set up Tailscale HTTPS",
              description: cause instanceof Error ? cause.message : "Try Settings → Connections.",
            }),
          ),
        );
      },
    },
  });
}

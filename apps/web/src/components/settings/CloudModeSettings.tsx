import { useAtomValue } from "@effect/atom-react";
import {
  disambiguateEnvironmentLabel,
  resolveLocalComputeWorkerState,
  toggleComputeEnvironmentId,
} from "@t3tools/client-runtime/cloud-mode";
import { linkRequestFailureMessage } from "@t3tools/client-runtime/link-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import { CheckIcon, CloudIcon, CpuIcon, LaptopIcon, LinkIcon, ServerIcon } from "lucide-react";
import { useState } from "react";

import { connectPairing } from "~/connection/onboarding";
import { setCloudEnvironmentId, useCloudEnvironmentId, useIsCloudMode } from "~/state/cloudMode";
import { useEnvironments, usePrimaryEnvironment } from "~/state/environments";
import { peerLinkEnvironment, useLinkableMachines } from "~/state/peerLinks";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { CloudHostSshSetup } from "./CloudHostSshSetup";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

export function CloudModeSettings() {
  const { environments } = useEnvironments();
  const primaryEnvironment = usePrimaryEnvironment();
  const cloudEnvironmentId = useCloudEnvironmentId();
  const isCloudMode = useIsCloudMode();
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupTab, setSetupTab] = useState<"saved" | "ssh" | "pair">("saved");
  const [pairingUrl, setPairingUrl] = useState("");
  const [isPairing, setIsPairing] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);

  const pairEnvironment = useAtomCommand(connectPairing, {
    label: "pair cloud VDS",
    reportFailure: false,
  });

  const search = searchableSetting("cloud-mode");
  const cloudEnvironment =
    environments.find((environment) => environment.environmentId === cloudEnvironmentId) ?? null;

  const envSummaries = environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    platform: environment.serverConfig?.environment.platform.os ?? null,
    displayUrl: environment.displayUrl,
    isPrimary: environment.environmentId === primaryEnvironment?.environmentId,
    connected: environment.connection.phase === "connected",
  }));

  const remoteEnvironments = environments.filter(
    (environment) => environment.environmentId !== primaryEnvironment?.environmentId,
  );

  const activateCloudHome = async (environmentId: EnvironmentId, label?: string) => {
    setSwitching(true);
    await setCloudEnvironmentId(environmentId);
    setSwitching(false);
    setSetupOpen(false);
    toastManager.add({
      type: "success",
      title: "Switched to Cloud mode",
      description: label
        ? `Conversations, projects, and files now default to ${label}.`
        : "Conversations, projects, and files now default to your Cloud VDS.",
    });
  };

  const switchToLocal = async () => {
    setSwitching(true);
    await setCloudEnvironmentId(null);
    setSwitching(false);
    setSetupOpen(false);
    toastManager.add({
      type: "success",
      title: "Switched to Local mode",
      description:
        "New threads and projects default to this computer. Existing VDS threads remain on your VDS.",
    });
  };

  const submitPairingUrl = async () => {
    const trimmed = pairingUrl.trim();
    if (!trimmed || isPairing) return;
    setIsPairing(true);
    setPairingError(null);
    const result = await pairEnvironment({ pairingUrl: trimmed });
    setIsPairing(false);
    if (result._tag === "Success") {
      setPairingUrl("");
      await activateCloudHome(result.value);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setPairingError(cause instanceof Error ? cause.message : "Could not pair with VDS.");
    }
  };

  const labelFor = (environmentId: EnvironmentId) => {
    const summary = envSummaries.find((entry) => entry.environmentId === environmentId);
    return summary ? disambiguateEnvironmentLabel(summary, envSummaries) : environmentId;
  };

  return (
    <SettingsSection id={search.id} title="Run mode">
      <SettingsRow
        title="Local or Cloud"
        description={
          isCloudMode
            ? "Cloud mode is active. Your VDS stores conversations, projects, and files; heavy CPU/GPU tasks offload to your local compute machine."
            : "Local mode is active (default). Mem runs directly on this computer."
        }
        control={
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant={!isCloudMode ? "default" : "outline"}
              disabled={switching || !isCloudMode}
              onClick={() => void switchToLocal()}
            >
              <LaptopIcon className="size-3.5" />
              Local
            </Button>
            <Button
              type="button"
              size="xs"
              variant={isCloudMode ? "default" : "outline"}
              disabled={switching}
              onClick={() => {
                setSetupTab(remoteEnvironments.length > 0 ? "saved" : "ssh");
                setSetupOpen((current) => (isCloudMode ? !current : true));
              }}
            >
              <CloudIcon className="size-3.5" />
              Cloud
            </Button>
          </div>
        }
      />

      {isCloudMode && cloudEnvironment ? (
        <div className={ITEM_ROW_CLASSNAME}>
          <div className={ITEM_ROW_INNER_CLASSNAME}>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <ConnectionStatusDot
                  tooltipText={cloudEnvironment.connection.phase}
                  dotClassName={
                    cloudEnvironment.connection.phase === "connected" ? "bg-success" : "bg-warning"
                  }
                  pingClassName={null}
                />
                <span className="text-sm font-medium text-foreground">
                  {labelFor(cloudEnvironment.environmentId)}
                </span>
                <Badge variant="info" size="sm">
                  Cloud home
                </Badge>
              </div>
              {cloudEnvironment.displayUrl ? (
                <p className="truncate text-xs text-muted-foreground">
                  {cloudEnvironment.displayUrl}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  setSetupTab("ssh");
                  setSetupOpen((open) => !open);
                }}
              >
                {setupOpen ? "Hide VDS setup" : "Change / Update VDS"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={switching}
                onClick={() => void switchToLocal()}
              >
                Switch to Local
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {setupOpen ? (
        <div className="space-y-4 border-t border-border/60 px-4 py-4">
          <div className="flex flex-wrap items-center gap-1.5">
            {remoteEnvironments.length > 0 ? (
              <Button
                type="button"
                size="xs"
                variant={setupTab === "saved" ? "secondary" : "ghost"}
                onClick={() => setSetupTab("saved")}
              >
                <ServerIcon className="size-3.5" />
                Saved VDS ({remoteEnvironments.length})
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant={setupTab === "ssh" ? "secondary" : "ghost"}
              onClick={() => setSetupTab("ssh")}
            >
              SSH setup / update
            </Button>
            <Button
              type="button"
              size="xs"
              variant={setupTab === "pair" ? "secondary" : "ghost"}
              onClick={() => setSetupTab("pair")}
            >
              <LinkIcon className="size-3.5" />
              Pairing link
            </Button>
          </div>

          {setupTab === "saved" ? (
            <div className="space-y-2">
              {remoteEnvironments.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No remote VDS saved yet. Set one up over SSH or paste a pairing link.
                </p>
              ) : (
                remoteEnvironments.map((environment) => {
                  const selected = environment.environmentId === cloudEnvironmentId;
                  return (
                    <div
                      key={environment.environmentId}
                      className="flex items-center justify-between gap-3 rounded-md border border-border/80 bg-background px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-foreground">
                          {labelFor(environment.environmentId)}
                        </p>
                        {environment.displayUrl ? (
                          <p className="truncate text-xs text-muted-foreground">
                            {environment.displayUrl}
                          </p>
                        ) : null}
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant={selected ? "secondary" : "default"}
                        disabled={switching || selected}
                        onClick={() =>
                          void activateCloudHome(
                            environment.environmentId,
                            labelFor(environment.environmentId),
                          )
                        }
                      >
                        {selected ? (
                          <>
                            <CheckIcon className="size-3" />
                            Active
                          </>
                        ) : (
                          "Use as Cloud home"
                        )}
                      </Button>
                    </div>
                  );
                })
              )}
            </div>
          ) : setupTab === "ssh" ? (
            <CloudHostSshSetup
              onPaired={(environmentId, result) => {
                void activateCloudHome(environmentId, result.environmentLabel ?? result.host);
              }}
            />
          ) : (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                void submitPairingUrl();
              }}
            >
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-foreground">VDS pairing link</span>
                <Input
                  value={pairingUrl}
                  onChange={(event) => setPairingUrl(event.currentTarget.value)}
                  placeholder="https://mem-vds.tailnet.ts.net/pair#token=…"
                  disabled={isPairing}
                  nativeInput
                  spellCheck={false}
                />
              </label>
              {pairingError ? (
                <Alert variant="error">
                  <AlertDescription>{pairingError}</AlertDescription>
                </Alert>
              ) : null}
              <Button
                type="submit"
                size="sm"
                disabled={isPairing || pairingUrl.trim().length === 0}
              >
                {isPairing ? <Spinner size="sm" /> : null}
                {isPairing ? "Signing in…" : "Sign in & enable Cloud mode"}
              </Button>
            </form>
          )}
        </div>
      ) : null}

      {isCloudMode && cloudEnvironment ? (
        <CloudComputeWorkersPanel
          cloudEnvironmentId={cloudEnvironment.environmentId}
          cloudLabel={labelFor(cloudEnvironment.environmentId)}
          cloudComputeIds={cloudEnvironment.serverConfig?.settings.computeEnvironmentIds ?? []}
          cloudLinksEnabled={
            cloudEnvironment.serverConfig?.settings.linkedEnvironmentsEnabled === true
          }
          localEnvironmentId={primaryEnvironment?.environmentId ?? null}
          localLabel={primaryEnvironment ? labelFor(primaryEnvironment.environmentId) : null}
          localLinksEnabled={
            primaryEnvironment?.serverConfig?.settings.linkedEnvironmentsEnabled === true
          }
          labelFor={labelFor}
        />
      ) : null}
    </SettingsSection>
  );
}

function CloudComputeWorkersPanel({
  cloudEnvironmentId,
  cloudLabel,
  cloudComputeIds,
  cloudLinksEnabled,
  localEnvironmentId,
  localLabel,
  localLinksEnabled,
  labelFor,
}: {
  readonly cloudEnvironmentId: EnvironmentId;
  readonly cloudLabel: string;
  readonly cloudComputeIds: ReadonlyArray<string>;
  readonly cloudLinksEnabled: boolean;
  readonly localEnvironmentId: EnvironmentId | null;
  readonly localLabel: string | null;
  readonly localLinksEnabled: boolean;
  readonly labelFor: (environmentId: EnvironmentId) => string;
}) {
  const canReadCloudLinks = useEnvironmentScope(cloudEnvironmentId, AuthAccessReadScope);
  const canWriteCloudSettings = useEnvironmentScope(cloudEnvironmentId, AuthSettingsWriteScope);
  const canLinkOnCloud = useAtomValue(peerLinkEnvironment.link.permissionAtom(cloudEnvironmentId));
  const canWriteLocalSettings = useEnvironmentScope(localEnvironmentId, AuthSettingsWriteScope);
  const canMintOnLocal = useEnvironmentScope(localEnvironmentId, AuthAccessWriteScope);

  const linksQuery = useEnvironmentQuery(
    canReadCloudLinks
      ? peerLinkEnvironment.list({ environmentId: cloudEnvironmentId, input: {} })
      : null,
  );
  const linkable = useLinkableMachines(cloudEnvironmentId, localEnvironmentId !== null);
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "update cloud compute settings",
    reportFailure: false,
  });
  const linkPeer = useAtomCommand(peerLinkEnvironment.link, {
    label: "link local compute machine",
    reportFailure: false,
  });

  const [localAddressOverride, setLocalAddressOverride] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const vdsLinks: ReadonlyArray<PeerLinkSummary> = linksQuery.data?.links ?? [];
  const workerState = resolveLocalComputeWorkerState({
    cloudEnvironmentId,
    localEnvironmentId,
    vdsLinks,
    computeEnvironmentIds: cloudComputeIds,
  });

  const localCandidate =
    localEnvironmentId !== null
      ? (linkable.find((entry) => entry.environmentId === localEnvironmentId) ?? null)
      : null;
  const discoveredLocalUrls = localCandidate?.urls ?? [];

  const toggleComputeWorker = async (targetId: EnvironmentId, enabled: boolean) => {
    if (!canWriteCloudSettings || busy) return;
    setBusy(true);
    setErrorMessage(null);
    const nextIds = toggleComputeEnvironmentId(cloudComputeIds, targetId, enabled);
    const result = await updateServerSettings({
      environmentId: cloudEnvironmentId,
      input: {
        patch: {
          ...(enabled && !cloudLinksEnabled ? { linkedEnvironmentsEnabled: true } : {}),
          computeEnvironmentIds: [...nextIds],
        },
      },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setErrorMessage(
        cause instanceof Error ? cause.message : "Could not update compute workers on VDS.",
      );
    }
  };

  const linkThisMachineAsCompute = async () => {
    if (localEnvironmentId === null || busy) return;
    const urls =
      localAddressOverride.trim().length > 0
        ? [localAddressOverride.trim(), ...discoveredLocalUrls]
        : discoveredLocalUrls;
    const [primaryUrl, ...alternateUrls] = urls;
    if (!primaryUrl) {
      setErrorMessage(
        "Enter this computer's reachable HTTPS or Tailscale address so your VDS can connect back to it.",
      );
      return;
    }
    setBusy(true);
    setErrorMessage(null);

    if (!localLinksEnabled && canWriteLocalSettings) {
      await updateServerSettings({
        environmentId: localEnvironmentId,
        input: { patch: { linkedEnvironmentsEnabled: true } },
      });
    }
    if (!cloudLinksEnabled && canWriteCloudSettings) {
      await updateServerSettings({
        environmentId: cloudEnvironmentId,
        input: { patch: { linkedEnvironmentsEnabled: true } },
      });
    }

    const minted = await mintPairingCodeOn(localEnvironmentId, "full-access");
    if (Result.isFailure(minted)) {
      setBusy(false);
      setErrorMessage(linkRequestFailureMessage(minted.failure));
      return;
    }

    const linked = await linkPeer({
      environmentId: cloudEnvironmentId,
      input: {
        url: primaryUrl,
        ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
        expectedEnvironmentId: localEnvironmentId,
        ...(localLabel ? { expectedLabel: localLabel } : {}),
        pairingCode: minted.success,
        access: "full-access",
      },
    });
    if (linked._tag !== "Success") {
      setBusy(false);
      if (!isAtomCommandInterrupted(linked)) {
        const cause = squashAtomCommandFailure(linked);
        setErrorMessage(
          cause instanceof Error ? cause.message : "Could not link this computer to your VDS.",
        );
      }
      return;
    }

    const nextIds = toggleComputeEnvironmentId(cloudComputeIds, localEnvironmentId, true);
    const updated = await updateServerSettings({
      environmentId: cloudEnvironmentId,
      input: {
        patch: {
          linkedEnvironmentsEnabled: true,
          computeEnvironmentIds: [...nextIds],
        },
      },
    });
    setBusy(false);
    if (updated._tag === "Success") {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Local compute worker ready",
          description: `Heavy CPU/GPU tasks on ${cloudLabel} will offload to ${localLabel ?? "this machine"} with automatic file sync.`,
        }),
      );
    } else if (!isAtomCommandInterrupted(updated)) {
      const cause = squashAtomCommandFailure(updated);
      setErrorMessage(
        cause instanceof Error ? cause.message : "Linked, but could not mark as compute worker.",
      );
    }
  };

  return (
    <div className="space-y-3 border-t border-border/60 px-4 py-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5">
            <CpuIcon className="size-3.5 text-muted-foreground" />
            <h4 className="text-xs font-medium text-foreground">Local compute offload</h4>
          </div>
          <p className="text-xs text-muted-foreground">
            Heavy builds, ML, video encoding, and test suites on {cloudLabel} automatically move to
            a compute machine below and sync changed files back.
          </p>
        </div>
        {workerState.kind === "linked-compute" ? (
          <Badge variant="success" size="sm">
            Active
          </Badge>
        ) : null}
      </div>

      {workerState.kind === "not-linked" &&
      localEnvironmentId !== null &&
      canLinkOnCloud &&
      canMintOnLocal ? (
        <div className="space-y-2.5 rounded-md border border-border/80 bg-muted/20 p-3">
          <p className="text-xs text-foreground">
            Link <span className="font-medium">{localLabel ?? "this computer"}</span> to{" "}
            <span className="font-medium">{cloudLabel}</span> so heavy tasks offload here
            automatically.
          </p>
          {discoveredLocalUrls.length === 0 ? (
            <label className="block space-y-1">
              <span className="block text-xs text-muted-foreground">
                This computer&apos;s reachable Tailscale / HTTPS address
              </span>
              <Input
                value={localAddressOverride}
                onChange={(event) => setLocalAddressOverride(event.currentTarget.value)}
                placeholder="https://my-pc.tailnet.ts.net"
                disabled={busy}
                nativeInput
                spellCheck={false}
              />
            </label>
          ) : (
            <Collapsible>
              <CollapsibleTrigger
                type="button"
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Using {discoveredLocalUrls[0]} (change address)
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="pt-2">
                  <Input
                    value={localAddressOverride}
                    onChange={(event) => setLocalAddressOverride(event.currentTarget.value)}
                    placeholder={discoveredLocalUrls[0]}
                    disabled={busy}
                    nativeInput
                    spellCheck={false}
                  />
                </div>
              </CollapsiblePanel>
            </Collapsible>
          )}
          <Button
            type="button"
            size="xs"
            disabled={busy}
            onClick={() => void linkThisMachineAsCompute()}
          >
            {busy ? <Spinner size="sm" /> : <CpuIcon className="size-3.5" />}
            {busy ? "Linking…" : "Enable this computer for heavy compute"}
          </Button>
        </div>
      ) : null}

      {errorMessage ? (
        <Alert variant="error">
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      {vdsLinks.length > 0 ? (
        <div className="space-y-1.5">
          {vdsLinks.map((link) => {
            const isCompute = cloudComputeIds.includes(link.environmentId);
            const isThisMachine = link.environmentId === localEnvironmentId;
            return (
              <div
                key={link.environmentId}
                className="flex items-center justify-between gap-3 rounded-md border border-border/70 bg-background px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-medium text-foreground">
                      {labelFor(link.environmentId)}
                    </span>
                    {isThisMachine ? (
                      <Badge variant="outline" size="sm">
                        This machine
                      </Badge>
                    ) : null}
                    {isCompute ? (
                      <Badge variant="success" size="sm">
                        Compute
                      </Badge>
                    ) : null}
                  </div>
                  <p className="truncate text-xs text-muted-foreground">{link.urls.join(", ")}</p>
                </div>
                <Switch
                  checked={isCompute}
                  disabled={busy || !canWriteCloudSettings}
                  onCheckedChange={(checked) =>
                    void toggleComputeWorker(link.environmentId, Boolean(checked))
                  }
                  aria-label={`Use ${link.label} as compute worker`}
                />
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

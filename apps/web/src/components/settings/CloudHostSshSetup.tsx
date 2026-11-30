import type {
  CloudHostInspectResult,
  CloudHostProvisionAction,
  CloudHostProvisionResult,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { RefreshCwIcon, ServerIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";

import { connectPairing } from "~/connection/onboarding";
import { cloudHostEnvironment } from "~/state/cloudHost";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";

export function CloudHostSshSetup({
  initialHost = "",
  defaultAction,
  onPaired,
  onProvisioned,
}: {
  readonly initialHost?: string;
  readonly defaultAction?: CloudHostProvisionAction;
  readonly onPaired?: (environmentId: EnvironmentId, result: CloudHostProvisionResult) => void;
  readonly onProvisioned?: (result: CloudHostProvisionResult) => void;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const sshHostsQuery = useEnvironmentQuery(
    primaryEnvironmentId !== null
      ? cloudHostEnvironment.discoverSsh({ environmentId: primaryEnvironmentId, input: {} })
      : null,
  );
  const inspectHost = useAtomCommand(cloudHostEnvironment.inspect, {
    label: "inspect cloud VDS over SSH",
    reportFailure: false,
  });
  const provisionHost = useAtomCommand(cloudHostEnvironment.provision, {
    label: "provision cloud VDS over SSH",
    reportFailure: false,
  });
  const pairEnvironment = useAtomCommand(connectPairing, {
    label: "pair cloud VDS",
    reportFailure: false,
  });

  const [host, setHost] = useState(initialHost);
  const [repoUrl, setRepoUrl] = useState("");
  const [branch, setBranch] = useState("mem-features");
  const [publicUrlOverride, setPublicUrlOverride] = useState("");
  const [inspected, setInspected] = useState<CloudHostInspectResult | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [provisioningAction, setProvisioningAction] = useState<CloudHostProvisionAction | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  if (primaryEnvironmentId === null) {
    return (
      <p className="text-xs text-muted-foreground">
        SSH setup requires a running local Mem server on this computer. Paste a pairing link
        instead.
      </p>
    );
  }

  const discoveredHosts = sshHostsQuery.data?.hosts ?? [];
  const busy = inspecting || provisioningAction !== null;

  const runInspect = async (targetHost: string) => {
    const trimmed = targetHost.trim();
    if (!trimmed || busy) return;
    setInspecting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    const result = await inspectHost({
      environmentId: primaryEnvironmentId,
      input: { host: trimmed },
    });
    setInspecting(false);
    if (result._tag === "Success") {
      setInspected(result.value);
      if (result.value.publicUrl && publicUrlOverride.length === 0) {
        setPublicUrlOverride(result.value.publicUrl);
      }
      if (result.value.gitBranch) {
        setBranch(result.value.gitBranch);
      }
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setErrorMessage(cause instanceof Error ? cause.message : "Could not reach host over SSH.");
    }
  };

  const runProvision = async (action: CloudHostProvisionAction) => {
    const trimmed = host.trim();
    if (!trimmed || busy) return;
    setProvisioningAction(action);
    setErrorMessage(null);
    setStatusMessage(
      action === "install"
        ? `Installing Mem on ${trimmed} over SSH…`
        : action === "update"
          ? `Updating Mem on ${trimmed} over SSH…`
          : `Minting a pairing link on ${trimmed}…`,
    );
    const result = await provisionHost({
      environmentId: primaryEnvironmentId,
      input: {
        host: trimmed,
        action,
        ...(repoUrl.trim().length > 0 ? { repoUrl: repoUrl.trim() } : {}),
        ...(branch.trim().length > 0 ? { branch: branch.trim() } : {}),
        ...(publicUrlOverride.trim().length > 0 ? { publicUrl: publicUrlOverride.trim() } : {}),
      },
    });
    if (result._tag !== "Success") {
      setProvisioningAction(null);
      setStatusMessage(null);
      if (!isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        setErrorMessage(cause instanceof Error ? cause.message : "Provisioning failed.");
      }
      return;
    }

    onProvisioned?.(result.value);
    if (onPaired) {
      setStatusMessage(`Signing in to ${result.value.publicUrl}…`);
      const paired = await pairEnvironment({ pairingUrl: result.value.pairingUrl });
      setProvisioningAction(null);
      if (paired._tag === "Success") {
        setStatusMessage(result.value.detail);
        onPaired(paired.value, result.value);
      } else if (!isAtomCommandInterrupted(paired)) {
        const cause = squashAtomCommandFailure(paired);
        setStatusMessage(null);
        setErrorMessage(
          cause instanceof Error
            ? `VDS ready, but pairing failed: ${cause.message}`
            : "VDS ready, but pairing failed.",
        );
      }
      return;
    }

    setProvisioningAction(null);
    setStatusMessage(result.value.detail);
  };

  const showInstallFields =
    defaultAction === "install" || inspected?.serviceStatus === "not_installed";

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <label className="block text-xs font-medium text-foreground" htmlFor="cloud-ssh-host">
          SSH host
        </label>
        <div className="flex items-center gap-2">
          <Input
            id="cloud-ssh-host"
            value={host}
            onChange={(event) => setHost(event.currentTarget.value)}
            placeholder="vds or root@your-vds"
            disabled={busy}
            nativeInput
            spellCheck={false}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || host.trim().length === 0}
            onClick={() => void runInspect(host)}
          >
            {inspecting ? <Spinner size="sm" /> : <TerminalIcon className="size-3.5" />}
            {inspecting ? "Checking…" : "Check"}
          </Button>
        </div>
        {discoveredHosts.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="text-xs text-muted-foreground">From SSH config:</span>
            {discoveredHosts.slice(0, 6).map((entry) => (
              <Button
                key={entry.alias}
                type="button"
                size="xs"
                variant={host.trim() === entry.alias ? "secondary" : "outline"}
                disabled={busy}
                onClick={() => {
                  setHost(entry.alias);
                  void runInspect(entry.alias);
                }}
              >
                {entry.alias}
              </Button>
            ))}
          </div>
        ) : null}
      </div>

      {inspected ? (
        <div className="space-y-2 rounded-md border border-border/80 bg-muted/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ServerIcon className="size-4 text-muted-foreground" />
              <span className="text-sm font-medium text-foreground">
                {inspected.environmentLabel ?? inspected.host}
              </span>
            </div>
            <Badge
              variant={
                inspected.serviceStatus === "running"
                  ? "success"
                  : inspected.serviceStatus === "stopped"
                    ? "warning"
                    : "secondary"
              }
            >
              {inspected.serviceStatus === "running"
                ? "Mem running"
                : inspected.serviceStatus === "stopped"
                  ? "Mem stopped"
                  : "Not installed"}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {[
              inspected.os && inspected.arch ? `${inspected.os} ${inspected.arch}` : null,
              inspected.nodeVersion ? `Node ${inspected.nodeVersion}` : "Node not found",
              inspected.gitCommit ? `${inspected.gitBranch ?? "git"}@${inspected.gitCommit}` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          {inspected.publicUrl ? (
            <p className="truncate text-xs text-muted-foreground">
              HTTPS address: <span className="text-foreground">{inspected.publicUrl}</span>
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="space-y-2">
        <label className="block space-y-1">
          <span className="block text-xs font-medium text-foreground">
            Reachable VDS URL (optional override)
          </span>
          <Input
            value={publicUrlOverride}
            onChange={(event) => setPublicUrlOverride(event.currentTarget.value)}
            placeholder="https://mem-vds.tailnet.ts.net"
            disabled={busy}
            nativeInput
            spellCheck={false}
          />
        </label>

        {showInstallFields ? (
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="block text-xs font-medium text-foreground">Git repository URL</span>
              <Input
                value={repoUrl}
                onChange={(event) => setRepoUrl(event.currentTarget.value)}
                placeholder="https://github.com/you/mem.git"
                disabled={busy}
                nativeInput
                spellCheck={false}
              />
            </label>
            <label className="block space-y-1">
              <span className="block text-xs font-medium text-foreground">Branch</span>
              <Input
                value={branch}
                onChange={(event) => setBranch(event.currentTarget.value)}
                placeholder="mem-features"
                disabled={busy}
                nativeInput
                spellCheck={false}
              />
            </label>
          </div>
        ) : null}
      </div>

      {statusMessage ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
          {provisioningAction !== null ? <Spinner size="sm" /> : null}
          {statusMessage}
        </p>
      ) : null}

      {errorMessage ? (
        <Alert variant="error">
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {inspected?.serviceStatus !== "not_installed" ? (
          <Button
            type="button"
            size="sm"
            disabled={busy || host.trim().length === 0}
            onClick={() => void runProvision("connect")}
          >
            {provisioningAction === "connect" ? <Spinner size="sm" /> : null}
            {onPaired ? "Connect & sign in" : "Mint pairing link"}
          </Button>
        ) : null}
        {inspected?.serviceStatus !== "not_installed" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || host.trim().length === 0}
            onClick={() => void runProvision("update")}
          >
            {provisioningAction === "update" ? (
              <Spinner size="sm" />
            ) : (
              <RefreshCwIcon className="size-3.5" />
            )}
            Update Mem & sign in
          </Button>
        ) : null}
        {showInstallFields ? (
          <Button
            type="button"
            size="sm"
            disabled={busy || host.trim().length === 0 || repoUrl.trim().length === 0}
            onClick={() => void runProvision("install")}
          >
            {provisioningAction === "install" ? <Spinner size="sm" /> : null}
            Install Mem & sign in
          </Button>
        ) : null}
      </div>
    </div>
  );
}

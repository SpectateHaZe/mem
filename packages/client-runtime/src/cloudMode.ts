import type { EnvironmentId, PeerLinkSummary } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";

export interface CloudModeEnvironmentSummary {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly platform?: string | null | undefined;
  readonly displayUrl?: string | null | undefined;
  readonly isPrimary?: boolean | undefined;
  readonly connected?: boolean | undefined;
}

export type CloudRunMode = "local" | "cloud";

/**
 * The environment new projects, scratch threads, and drafts target by default:
 * the configured Cloud VDS when present in the client's saved environments,
 * otherwise the local primary environment.
 */
export function resolveHomeEnvironmentId(input: {
  readonly cloudEnvironmentId: string | null | undefined;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>;
}): EnvironmentId | null {
  if (input.cloudEnvironmentId) {
    const match = input.environments.find(
      (environment) => environment.environmentId === input.cloudEnvironmentId,
    );
    if (match !== undefined) return match.environmentId;
  }
  return input.primaryEnvironmentId;
}

export function isCloudModeActive(input: {
  readonly cloudEnvironmentId: string | null | undefined;
  readonly environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>;
}): boolean {
  if (!input.cloudEnvironmentId) return false;
  return input.environments.some(
    (environment) => environment.environmentId === input.cloudEnvironmentId,
  );
}

/**
 * Formats a human-readable platform suffix for distinguishing two machines
 * that share the same Mem label (for example, a Windows PC and a MacBook
 * both named "spec").
 */
function formatPlatformHint(platform: string | null | undefined): string | null {
  switch (platform) {
    case "win32":
    case "windows":
      return "Windows";
    case "darwin":
      return "macOS";
    case "linux":
      return "Linux";
    default:
      return null;
  }
}

/**
 * A machine as Cloud mode names it to the VDS and its agents: "spec (macOS)", so two machines
 * the user named alike are never confused in errors, settings or the agent's own notes.
 */
export function deviceLabel(label: string, platform: string | null | undefined): string {
  const hint = formatPlatformHint(platform);
  return hint === null ? label : `${label} (${hint})`;
}

export function disambiguateEnvironmentLabel(
  environment: CloudModeEnvironmentSummary,
  allEnvironments: ReadonlyArray<CloudModeEnvironmentSummary>,
): string {
  const normalized = environment.label.trim().toLowerCase();
  const duplicates = allEnvironments.filter(
    (candidate) => candidate.label.trim().toLowerCase() === normalized,
  );
  if (duplicates.length <= 1) return environment.label;

  const platformHint = formatPlatformHint(environment.platform);
  if (platformHint !== null) {
    const samePlatform = duplicates.filter(
      (candidate) => formatPlatformHint(candidate.platform) === platformHint,
    );
    if (samePlatform.length <= 1) return `${environment.label} (${platformHint})`;
  }

  if (environment.displayUrl) {
    const parsed = URL.parse(environment.displayUrl);
    const hostHint = parsed?.host ?? environment.displayUrl;
    return platformHint !== null
      ? `${environment.label} (${platformHint} · ${hostHint})`
      : `${environment.label} (${hostHint})`;
  }

  const shortId = environment.environmentId.slice(0, 8);
  return platformHint !== null
    ? `${environment.label} (${platformHint} · ${shortId})`
    : `${environment.label} (${shortId})`;
}

export type LocalComputeWorkerState =
  | { readonly kind: "no-local" }
  | { readonly kind: "same-as-cloud" }
  | { readonly kind: "linked-compute"; readonly link: PeerLinkSummary }
  | { readonly kind: "linked-not-compute"; readonly link: PeerLinkSummary }
  | { readonly kind: "not-linked" };

export function resolveLocalComputeWorkerState(input: {
  readonly cloudEnvironmentId: EnvironmentId;
  readonly localEnvironmentId: EnvironmentId | null;
  readonly vdsLinks: ReadonlyArray<PeerLinkSummary>;
  readonly computeEnvironmentIds: ReadonlyArray<string>;
}): LocalComputeWorkerState {
  if (input.localEnvironmentId === null) return { kind: "no-local" };
  if (input.localEnvironmentId === input.cloudEnvironmentId) return { kind: "same-as-cloud" };
  const link = input.vdsLinks.find(
    (candidate) => candidate.environmentId === input.localEnvironmentId,
  );
  if (link === undefined) return { kind: "not-linked" };
  const isCompute = input.computeEnvironmentIds.includes(input.localEnvironmentId);
  return isCompute ? { kind: "linked-compute", link } : { kind: "linked-not-compute", link };
}

export function toggleComputeEnvironmentId(
  current: ReadonlyArray<string>,
  environmentId: EnvironmentId,
  enabled: boolean,
): ReadonlyArray<string> {
  const next = new Set(current);
  if (enabled) next.add(environmentId);
  else next.delete(environmentId);
  return [...next];
}

export type ComputeAutoLinkStep =
  | { readonly kind: "done" }
  | { readonly kind: "link"; readonly urls: ReadonlyArray<string> }
  | { readonly kind: "needs-address" };

/**
 * What Cloud mode still has to do to make this computer the VDS's compute worker. A machine
 * already linked keeps the compute choice the user made for it.
 */
export function resolveComputeAutoLinkStep(input: {
  readonly workerState: LocalComputeWorkerState;
  readonly localUrls: ReadonlyArray<string>;
}): ComputeAutoLinkStep {
  if (input.workerState.kind !== "not-linked") return { kind: "done" };
  // Loopback on the VDS is the VDS itself, never this computer.
  const urls = input.localUrls.filter((url) => {
    try {
      return !isLoopbackHost(new URL(url).hostname);
    } catch {
      return false;
    }
  });
  return urls.length > 0 ? { kind: "link", urls } : { kind: "needs-address" };
}

import { isCloudModeActive, resolveHomeEnvironmentId } from "@t3tools/client-runtime/cloud-mode";
import type { EnvironmentId } from "@t3tools/contracts";

import { updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { useEnvironments, usePrimaryEnvironmentId } from "./environments";

export function useCloudEnvironmentId(): EnvironmentId | null {
  const raw = useClientSettings((settings) => settings.cloudEnvironmentId);
  return raw ? (raw as EnvironmentId) : null;
}

export function useIsCloudMode(): boolean {
  const cloudEnvironmentId = useCloudEnvironmentId();
  const { environments } = useEnvironments();
  return isCloudModeActive({ cloudEnvironmentId, environments });
}

/**
 * The environment new projects, scratch threads, and drafts default to:
 * the Cloud home VDS in Cloud mode, or the local primary environment in Local mode.
 */
export function useHomeEnvironmentId(): EnvironmentId | null {
  const cloudEnvironmentId = useCloudEnvironmentId();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  return resolveHomeEnvironmentId({
    cloudEnvironmentId,
    primaryEnvironmentId,
    environments,
  });
}

export async function setCloudEnvironmentId(environmentId: EnvironmentId | null): Promise<void> {
  await updateClientSettings({ cloudEnvironmentId: environmentId });
}

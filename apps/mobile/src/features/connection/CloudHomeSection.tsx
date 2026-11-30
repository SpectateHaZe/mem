import { disambiguateEnvironmentLabel } from "@t3tools/client-runtime/cloud-mode";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useEnvironments } from "../../state/environments";
import { SettingsSection } from "../settings/components/SettingsSection";

export function CloudHomeSection() {
  const { environments } = useEnvironments();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const updatePreferences = useAtomSet(updateMobilePreferencesAtom);

  const cloudEnvironmentId = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.cloudEnvironmentId ?? null)
    : null;

  const summaries = environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    platform: environment.serverConfig?.environment.platform.os ?? null,
    displayUrl: environment.displayUrl,
  }));

  const setCloudHome = (environmentId: EnvironmentId | null) => {
    updatePreferences({ cloudEnvironmentId: environmentId });
  };

  if (environments.length === 0) return null;

  return (
    <View className="mb-5 gap-2">
      <SettingsSection title="Run mode · Cloud home">
        <ListChoiceRow
          label="Local / Choose per thread"
          description="Use each thread's own machine without a single Cloud VDS home."
          selected={cloudEnvironmentId === null}
          onPress={() => setCloudHome(null)}
        />
        {environments.map((environment) => {
          const summary = summaries.find(
            (candidate) => candidate.environmentId === environment.environmentId,
          );
          const label = summary
            ? disambiguateEnvironmentLabel(summary, summaries)
            : environment.label;
          return (
            <ListChoiceRow
              key={environment.environmentId}
              label={label}
              {...(environment.displayUrl ? { description: environment.displayUrl } : {})}
              selected={cloudEnvironmentId === environment.environmentId}
              separated
              onPress={() => setCloudHome(environment.environmentId)}
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-xs text-foreground-muted">
        Choose your VDS as Cloud home so new threads default there across all devices. Heavy CPU/GPU
        tasks offload to your linked local compute machine.
      </Text>
    </View>
  );
}

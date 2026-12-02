import { AmazonErgoSettings, ProviderSetupError } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  createCodexAdapterV2,
  type CodexAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import {
  AMAZON_ERGO_DRIVER_KIND,
  AMAZON_ERGO_NO_RUNTIME_MESSAGE,
  AMAZON_ERGO_NOT_CONFIGURED_MESSAGE,
  amazonErgoCodexRuntime,
  amazonErgoSnapshot,
  resolveAmazonErgoCredentials,
} from "../amazonErgo.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import type { CodexEffectiveRuntime } from "../CodexManagedRuntime.ts";
import { ProviderDriverError } from "../Errors.ts";

const decodeSettings = Schema.decodeSync(AmazonErgoSettings);
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: AMAZON_ERGO_DRIVER_KIND,
  packageName: null,
});

export type AmazonErgoDriverEnv =
  | CodexAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | CodexInstallation.CodexInstallation;

/**
 * Ergo on Amazon Bedrock, run through Mem's Codex adapter in a Codex home of
 * its own, so it shares no config or sign-in with any Codex instance.
 */
export const AmazonErgoDriver: ProviderDriver<AmazonErgoSettings, AmazonErgoDriverEnv> = {
  driverKind: AMAZON_ERGO_DRIVER_KIND,
  metadata: {
    displayName: "Amazon Ergo",
    supportsMultipleInstances: true,
  },
  configSchema: AmazonErgoSettings,
  defaultConfig: (): AmazonErgoSettings => decodeSettings({}),
  create: Effect.fn("AmazonErgoDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const host = yield* ProviderHost.ProviderHost;
    const installation = yield* CodexInstallation.CodexInstallation;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const homePath = path.join(host.paths.stateDir, "providers", "amazonErgo", instanceId, "codex");
    const credentials = resolveAmazonErgoCredentials(config);
    const continuationIdentity = {
      driverKind: AMAZON_ERGO_DRIVER_KIND,
      continuationKey: `${AMAZON_ERGO_DRIVER_KIND}:home:${homePath}`,
    };
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: AMAZON_ERGO_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });

    const setupError = (operation: string, detail: string) =>
      new ProviderSetupError({ instanceId, operation, detail });
    const resolveRuntime = Effect.gen(function* () {
      if (credentials === undefined)
        return yield* setupError("runtime", AMAZON_ERGO_NOT_CONFIGURED_MESSAGE);
      const executable = yield* installation
        .acquire()
        .pipe(Effect.mapError(() => setupError("install", AMAZON_ERGO_NO_RUNTIME_MESSAGE)));
      yield* fileSystem
        .makeDirectory(homePath, { recursive: true })
        .pipe(
          Effect.mapError(() =>
            setupError("runtime", "Could not prepare the Amazon Ergo runtime directory."),
          ),
        );
      return {
        ...amazonErgoCodexRuntime({
          credentials,
          binaryPath: executable.executablePath,
          homePath,
          environment: processEnv,
        }),
        revision: credentials.kind,
      } satisfies CodexEffectiveRuntime;
    });

    const effectiveConfig = { ...config, enabled } satisfies AmazonErgoSettings;
    const checkSnapshot = Effect.gen(function* () {
      const executable = enabled
        ? yield* installation.resolve().pipe(Effect.option)
        : Option.none();
      return stampIdentity(
        amazonErgoSnapshot({
          settings: effectiveConfig,
          enabled,
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          codexVersion: Option.isSome(executable) ? executable.value.version : null,
        }),
      );
    });
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<AmazonErgoSettings>>(
      {
        resolveMaintenance: () => Effect.succeed(MAINTENANCE),
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: () => checkSnapshot,
        checkProvider: checkSnapshot,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: AMAZON_ERGO_DRIVER_KIND,
            instanceId,
            detail: "Failed to build Amazon Ergo snapshot.",
            cause,
          }),
      ),
    );

    // The adapter launches every session from `resolveRuntime`; this config only seeds its home.
    const placeholder = amazonErgoCodexRuntime({
      credentials: credentials ?? { kind: "apiKey", apiKey: "", region: "" },
      binaryPath: "codex",
      homePath,
      environment: processEnv,
    });
    const orchestrationAdapter = yield* createCodexAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: placeholder.config,
      },
      {
        onUsageLimits: (update) => snapshot.applyUsageLimits(update),
        resolveRuntime,
        compatibility: installation.compatibility,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: AMAZON_ERGO_DRIVER_KIND,
            instanceId,
            detail: "Failed to build Amazon Ergo orchestration adapter.",
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeCodexTextGeneration(
      placeholder.config,
      placeholder.environment,
      snapshot.getSnapshot.pipe(Effect.map((value) => value.models)),
      resolveRuntime,
    );

    return {
      instanceId,
      driverKind: AMAZON_ERGO_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};

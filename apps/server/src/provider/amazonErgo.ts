import {
  AMAZON_ERGO_MODELS,
  type AmazonErgoSettings,
  CodexSettings,
  ProviderDriverKind,
  type ServerProviderAuth,
  type ServerProviderModel,
  settingsSecretLiteral,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  type ProviderProbeResult,
  providerModelsFromSettings,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Schema from "effect/Schema";

export const AMAZON_ERGO_DRIVER_KIND = ProviderDriverKind.make("amazonErgo");
const AMAZON_ERGO_DEFAULT_REGION = "us-west-2";
/** First Codex release verified to ship the `amazon-bedrock-runtime` provider. */
const AMAZON_ERGO_MIN_CODEX_VERSION = "0.172.0";
export const AMAZON_ERGO_NOT_CONFIGURED_MESSAGE =
  "Amazon Ergo is not configured. Add a Bedrock API key, or an AWS access key ID and secret access key, in Settings > Providers > Amazon Ergo.";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);

// The Bedrock model card lists these levels; "none" returns 400.
const ERGO_EFFORT_LEVELS = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium", isDefault: true },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
  { value: "max", label: "Max" },
] as const;

const ERGO_CAPABILITIES = createModelCapabilities({
  optionDescriptors: [
    buildSelectOptionDescriptor({
      id: "reasoningEffort",
      label: "Reasoning",
      options: ERGO_EFFORT_LEVELS,
    }),
  ],
});

const AMAZON_ERGO_SERVER_MODELS: ReadonlyArray<ServerProviderModel> = AMAZON_ERGO_MODELS.map(
  (model) => ({
    slug: model.slug,
    name: model.name,
    isCustom: false,
    capabilities: ERGO_CAPABILITIES,
  }),
);

export type AmazonErgoCredentials =
  | { readonly kind: "apiKey"; readonly apiKey: string; readonly region: string }
  | {
      readonly kind: "accessKeys";
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken: string;
      readonly region: string;
    };

/** `undefined` means Ergo is not configured; half an access key pair counts as not configured. */
export function resolveAmazonErgoCredentials(
  settings: AmazonErgoSettings,
): AmazonErgoCredentials | undefined {
  const region = settings.region.trim() || AMAZON_ERGO_DEFAULT_REGION;
  const apiKey = settingsSecretLiteral(settings.apiKey).trim();
  if (apiKey) return { kind: "apiKey", apiKey, region };
  const accessKeyId = settings.accessKeyId.trim();
  const secretAccessKey = settingsSecretLiteral(settings.secretAccessKey).trim();
  if (!accessKeyId || !secretAccessKey) return undefined;
  return {
    kind: "accessKeys",
    accessKeyId,
    secretAccessKey,
    sessionToken: settingsSecretLiteral(settings.sessionToken).trim(),
    region,
  };
}

function amazonErgoAuth(credentials: AmazonErgoCredentials | undefined): ServerProviderAuth {
  if (credentials === undefined) return { status: "unauthenticated" };
  return {
    status: "authenticated",
    type: "api_key",
    label: credentials.kind === "apiKey" ? "Bedrock API key" : "AWS access key",
  };
}

// Variables that would send Ergo's requests elsewhere or with other credentials.
const AMBIENT_OVERRIDES = [
  "ACCESS_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "T3CODE_CODEX_LAUNCH_ARGS",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
] as const;

/**
 * Codex's built-in `amazon-bedrock-runtime` provider calls the endpoint the Ergo
 * model card documents, `bedrock-runtime.<region>.amazonaws.com/openai/v1`
 * (Responses API), with a bearer key or SigV4. Ergo has no server-side tools,
 * so web search must be off or every turn fails.
 */
const AMAZON_ERGO_CODEX_LAUNCH_ARGS = [
  'model_provider="amazon-bedrock-runtime"',
  'web_search="disabled"',
  "model_context_window=1048568",
]
  .map((value) => `-c ${JSON.stringify(value)}`)
  .join(" ");

export function amazonErgoCodexRuntime(input: {
  readonly credentials: AmazonErgoCredentials;
  readonly binaryPath: string;
  readonly homePath: string;
  readonly environment: NodeJS.ProcessEnv;
}): { readonly config: CodexSettings; readonly environment: NodeJS.ProcessEnv } {
  const environment: NodeJS.ProcessEnv = { ...input.environment };
  for (const name of AMBIENT_OVERRIDES) delete environment[name];
  const { credentials } = input;
  environment.CODEX_HOME = input.homePath;
  environment.AWS_REGION = credentials.region;
  if (credentials.kind === "apiKey") {
    environment.AWS_BEARER_TOKEN_BEDROCK = credentials.apiKey;
  } else {
    environment.AWS_ACCESS_KEY_ID = credentials.accessKeyId;
    environment.AWS_SECRET_ACCESS_KEY = credentials.secretAccessKey;
    if (credentials.sessionToken) environment.AWS_SESSION_TOKEN = credentials.sessionToken;
  }
  return {
    config: decodeCodexSettings({
      enabled: true,
      binaryPath: input.binaryPath,
      homePath: input.homePath,
      launchArgs: AMAZON_ERGO_CODEX_LAUNCH_ARGS,
    }),
    environment,
  };
}

export const AMAZON_ERGO_NO_RUNTIME_MESSAGE =
  "Amazon Ergo runs on the Codex runtime, which is not installed here. Install the Codex CLI on this machine, or set up managed Codex in Settings > Providers > Codex.";

/** `codexVersion` is the resolved Codex runtime's version, or `null` when there is none. */
export function amazonErgoSnapshot(input: {
  readonly settings: AmazonErgoSettings;
  readonly enabled: boolean;
  readonly checkedAt: string;
  readonly codexVersion: string | null;
}): ServerProviderDraft {
  const credentials = resolveAmazonErgoCredentials(input.settings);
  const installed = input.codexVersion !== null;
  const probe: ProviderProbeResult =
    credentials === undefined
      ? {
          installed,
          version: input.codexVersion,
          status: "error",
          auth: amazonErgoAuth(undefined),
          message: AMAZON_ERGO_NOT_CONFIGURED_MESSAGE,
        }
      : input.codexVersion === null
        ? {
            installed: false,
            version: null,
            status: "error",
            auth: amazonErgoAuth(credentials),
            message: AMAZON_ERGO_NO_RUNTIME_MESSAGE,
          }
        : compareSemverVersions(input.codexVersion, AMAZON_ERGO_MIN_CODEX_VERSION) < 0
          ? {
              installed: true,
              version: input.codexVersion,
              status: "warning",
              auth: amazonErgoAuth(credentials),
              message: `Amazon Ergo needs Codex ${AMAZON_ERGO_MIN_CODEX_VERSION} or later; this machine has ${input.codexVersion}.`,
            }
          : {
              installed: true,
              version: input.codexVersion,
              status: "ready",
              auth: amazonErgoAuth(credentials),
            };
  return buildServerProvider({
    presentation: {
      displayName: "Amazon Ergo",
      showInteractionModeToggle: true,
      reportsContextWindow: true,
    },
    enabled: input.enabled,
    checkedAt: input.checkedAt,
    models: providerModelsFromSettings(
      AMAZON_ERGO_SERVER_MODELS,
      input.settings.customModels,
      ERGO_CAPABILITIES,
    ),
    slashCommands: [
      COMPACT_SLASH_COMMAND,
      {
        name: "goal",
        description: "Set a goal Ergo keeps working toward until it is done",
        input: { hint: "Objective, or pause, resume, clear" },
      },
    ],
    probe,
  });
}

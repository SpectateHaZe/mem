import * as NodeAssert from "node:assert/strict";

import { AmazonErgoSettings } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, it } from "vite-plus/test";

import {
  AMAZON_ERGO_NO_RUNTIME_MESSAGE,
  AMAZON_ERGO_NOT_CONFIGURED_MESSAGE,
  amazonErgoCodexRuntime,
  amazonErgoSnapshot,
  resolveAmazonErgoCredentials,
} from "./amazonErgo.ts";
import { codexAppServerArgs, resolveCodexLaunchArgs } from "./codexLaunchArgs.ts";

const decodeSettings = Schema.decodeUnknownSync(AmazonErgoSettings);
const settings = (input: Partial<Record<keyof AmazonErgoSettings, unknown>> = {}) =>
  decodeSettings({ enabled: true, ...input });

const snapshot = (
  input: Partial<Record<keyof AmazonErgoSettings, unknown>>,
  codexVersion: string | null,
) =>
  amazonErgoSnapshot({
    settings: settings(input),
    enabled: true,
    checkedAt: "2026-12-02T00:00:00.000Z",
    codexVersion,
  });

describe("resolveAmazonErgoCredentials", () => {
  it("treats missing or half-entered credentials as not configured", () => {
    for (const input of [
      {},
      { accessKeyId: "AKIAEXAMPLE" },
      { secretAccessKey: "secret" },
      { apiKey: "   ", region: "us-east-2" },
    ]) {
      NodeAssert.equal(resolveAmazonErgoCredentials(settings(input)), undefined);
    }
  });

  it("prefers the Bedrock API key and defaults the region", () => {
    NodeAssert.deepStrictEqual(
      resolveAmazonErgoCredentials(
        settings({ apiKey: "ABSKkey", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret" }),
      ),
      { kind: "apiKey", apiKey: "ABSKkey", region: "us-west-2" },
    );
  });
});

describe("amazonErgoSnapshot", () => {
  it("reports an unconfigured instance as signed out with setup guidance", () => {
    const draft = snapshot({}, "0.172.0");
    NodeAssert.equal(draft.status, "error");
    NodeAssert.equal(draft.auth.status, "unauthenticated");
    NodeAssert.equal(draft.message, AMAZON_ERGO_NOT_CONFIGURED_MESSAGE);
  });

  it("is ready with both inference profiles once credentials and Codex exist", () => {
    const draft = snapshot({ apiKey: "ABSKkey" }, "0.172.0");
    NodeAssert.equal(draft.status, "ready");
    NodeAssert.deepStrictEqual(draft.auth, {
      status: "authenticated",
      type: "api_key",
      label: "Bedrock API key",
    });
    NodeAssert.deepStrictEqual(
      draft.models.map((model) => [model.slug, model.name]),
      [
        ["global.amazon.ergo-1.0", "Amazon Ergo"],
        ["us.amazon.ergo-1.0", "Amazon Ergo (US)"],
      ],
    );
    const effort = draft.models[0]?.capabilities?.optionDescriptors?.[0];
    NodeAssert.equal(effort?.id, "reasoningEffort");
    NodeAssert.deepStrictEqual(
      effort?.type === "select" ? effort.options.map((option) => option.id) : [],
      ["low", "medium", "high", "xhigh", "max"],
    );
  });

  it("explains a missing or too-old Codex runtime", () => {
    const missing = snapshot({ apiKey: "ABSKkey" }, null);
    NodeAssert.equal(missing.status, "error");
    NodeAssert.equal(missing.installed, false);
    NodeAssert.equal(missing.message, AMAZON_ERGO_NO_RUNTIME_MESSAGE);
    NodeAssert.equal(snapshot({ apiKey: "ABSKkey" }, "0.160.0").status, "warning");
  });
});

describe("amazonErgoCodexRuntime", () => {
  const ambient = {
    PATH: "/usr/bin",
    OPENAI_API_KEY: "sk-ambient",
    T3CODE_CODEX_LAUNCH_ARGS: "-c model_provider=openai",
    AWS_PROFILE: "ambient",
    AWS_BEARER_TOKEN_BEDROCK: "ambient-token",
    AWS_ACCESS_KEY_ID: "AKIAAMBIENT",
    AWS_SESSION_TOKEN: "ambient-session",
  };

  it("launches Codex's Bedrock runtime provider with only the configured API key", () => {
    const runtime = amazonErgoCodexRuntime({
      credentials: { kind: "apiKey", apiKey: "ABSKkey", region: "eu-west-1" },
      binaryPath: "/opt/codex",
      homePath: "/state/ergo",
      environment: ambient,
    });
    NodeAssert.deepStrictEqual(runtime.environment, {
      PATH: "/usr/bin",
      CODEX_HOME: "/state/ergo",
      AWS_REGION: "eu-west-1",
      AWS_BEARER_TOKEN_BEDROCK: "ABSKkey",
    });
    NodeAssert.equal(runtime.config.binaryPath, "/opt/codex");
    NodeAssert.equal(runtime.config.homePath, "/state/ergo");
    NodeAssert.deepStrictEqual(
      codexAppServerArgs(resolveCodexLaunchArgs(runtime.config.launchArgs, runtime.environment)),
      [
        "app-server",
        "-c",
        'model_provider="amazon-bedrock-runtime"',
        "-c",
        'web_search="disabled"',
        "-c",
        "model_context_window=1048568",
      ],
    );
  });

  it("passes access keys for SigV4 and drops ambient AWS credentials", () => {
    const runtime = amazonErgoCodexRuntime({
      credentials: {
        kind: "accessKeys",
        accessKeyId: "AKIAEXAMPLE",
        secretAccessKey: "secret",
        sessionToken: "",
        region: "us-east-2",
      },
      binaryPath: "codex",
      homePath: "/state/ergo",
      environment: ambient,
    });
    NodeAssert.deepStrictEqual(runtime.environment, {
      PATH: "/usr/bin",
      CODEX_HOME: "/state/ergo",
      AWS_REGION: "us-east-2",
      AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "secret",
    });
  });
});

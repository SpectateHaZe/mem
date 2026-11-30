import {
  CloudHostError,
  type CloudHostInspectInput,
  type CloudHostInspectResult,
  type CloudHostProvisionInput,
  type CloudHostProvisionResult,
  type CloudHostSshHost,
  EnvironmentId,
} from "@t3tools/contracts";
import { discoverSshHosts as discoverSshConfigHosts } from "@t3tools/ssh/config";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const isCloudHostError = Schema.is(CloudHostError);
const DEFAULT_PORT = 3773;
const DEFAULT_SERVICE_NAME = "mem";
const DEFAULT_INSTALL_DIR = "/opt/mem/src";
const DEFAULT_BASE_DIR = "/home/mem/.mem";
const DEFAULT_BRANCH = "mem-features";
const INSPECT_TIMEOUT = Duration.seconds(25);
const PROVISION_TIMEOUT = Duration.minutes(15);

/** Strict SSH destination / alias check: rejects flags, whitespace, and shell metacharacters. */
export function validateSshHost(raw: string): string | null {
  const host = raw.trim();
  if (host.length === 0 || host.length > 255) return null;
  if (host.startsWith("-")) return null;
  if (!/^[A-Za-z0-9._@:[\]-]+$/u.test(host)) return null;
  return host;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function rewritePairingUrlOrigin(rawPairingUrl: string, publicUrl: string): string {
  const parsedPairing = URL.parse(rawPairingUrl.trim());
  const parsedPublic = URL.parse(publicUrl.trim());
  if (parsedPairing === null || parsedPublic === null) return rawPairingUrl.trim();
  return `${parsedPublic.origin}${parsedPairing.pathname}${parsedPairing.search}${parsedPairing.hash}`;
}

const DescriptorSummary = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
const decodeDescriptorSummary = Schema.decodeUnknownOption(
  Schema.fromJsonString(DescriptorSummary),
);

export function parseInspectOutput(
  host: string,
  defaults: {
    readonly port: number;
    readonly serviceName: string;
    readonly installDir: string;
    readonly baseDir: string;
  },
  stdout: string,
): CloudHostInspectResult {
  const kv = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key.startsWith("MEM_")) kv.set(key, val);
  }
  const nonEmpty = (key: string): string | null => {
    const v = kv.get(key);
    return v && v.length > 0 ? v : null;
  };
  const rawStatus = nonEmpty("MEM_SERVICE_STATUS");
  const serviceStatus: CloudHostInspectResult["serviceStatus"] =
    rawStatus === "running" || rawStatus === "stopped" ? rawStatus : "not_installed";
  const descriptorJson = nonEmpty("MEM_DESCRIPTOR_JSON");
  const descriptor =
    descriptorJson !== null
      ? Option.getOrUndefined(decodeDescriptorSummary(descriptorJson))
      : undefined;

  return {
    host,
    reachable: kv.size > 0,
    os: nonEmpty("MEM_OS"),
    arch: nonEmpty("MEM_ARCH"),
    sshUser: nonEmpty("MEM_SSH_USER"),
    serviceStatus,
    serviceName: defaults.serviceName,
    port: defaults.port,
    installDir: defaults.installDir,
    baseDir: defaults.baseDir,
    nodePath: nonEmpty("MEM_NODE_PATH"),
    nodeVersion: nonEmpty("MEM_NODE_VERSION"),
    gitCommit: nonEmpty("MEM_GIT_COMMIT"),
    gitBranch: nonEmpty("MEM_GIT_BRANCH"),
    publicUrl: nonEmpty("MEM_PUBLIC_URL"),
    environmentId: descriptor?.environmentId ?? null,
    environmentLabel: descriptor?.label ?? null,
    tailscaleInstalled: nonEmpty("MEM_TAILSCALE_INSTALLED") === "1",
    detail: nonEmpty("MEM_DETAIL"),
  };
}

export class CloudHostSshService extends Context.Service<
  CloudHostSshService,
  {
    readonly discoverSshHosts: () => Effect.Effect<ReadonlyArray<CloudHostSshHost>, CloudHostError>;
    readonly inspect: (
      input: CloudHostInspectInput,
    ) => Effect.Effect<CloudHostInspectResult, CloudHostError>;
    readonly provision: (
      input: CloudHostProvisionInput,
    ) => Effect.Effect<CloudHostProvisionResult, CloudHostError>;
  }
>()("t3/cloud/CloudHostSshService") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* Config.all({
    home: Config.String("HOME").pipe(Config.option),
    userProfile: Config.String("USERPROFILE").pipe(Config.option),
  });
  // Windows first: Git Bash sets HOME to a POSIX path (/c/Users/…) that Node cannot open.
  const homeDir = Option.getOrUndefined(env.userProfile) ?? Option.getOrUndefined(env.home) ?? "";

  /**
   * Runs `ssh` with a BOM-stripped temporary copy of `~/.ssh/config` when the
   * user's file starts with a UTF-8 BOM (which Git Bash's OpenSSH rejects),
   * never modifying `~/.ssh/config`.
   */
  const runSshScript = Effect.fn("CloudHostSshService.runSshScript")(function* (
    host: string,
    remoteScript: string,
    timeout: Duration.Duration,
  ) {
    const validHost = validateSshHost(host);
    if (validHost === null) {
      return yield* new CloudHostError({
        reason: "invalid_host",
        message: `"${host}" is not a valid SSH host or alias.`,
      });
    }
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const extraConfigArgs: Array<string> = [];
        if (homeDir.length > 0) {
          const sshConfigPath = path.join(homeDir, ".ssh", "config");
          const exists = yield* fs.exists(sshConfigPath).pipe(Effect.orElseSucceed(() => false));
          if (exists) {
            const raw = yield* fs
              .readFile(sshConfigPath)
              .pipe(Effect.orElseSucceed(() => new Uint8Array()));
            // Checked as bytes: decoding to a string already drops the BOM.
            if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
              const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mem-ssh-config-" }).pipe(
                Effect.mapError(
                  (cause) =>
                    new CloudHostError({
                      reason: "ssh_failed",
                      message: "Could not prepare temporary SSH config.",
                      cause,
                    }),
                ),
              );
              const cleanPath = path.join(tempDir, "config");
              yield* fs.writeFile(cleanPath, raw.subarray(3)).pipe(
                Effect.mapError(
                  (cause) =>
                    new CloudHostError({
                      reason: "ssh_failed",
                      message: "Could not write BOM-clean SSH config copy.",
                      cause,
                    }),
                ),
              );
              extraConfigArgs.push("-F", cleanPath);
            }
          }
        }

        const args = [
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=10",
          "-o",
          "StrictHostKeyChecking=accept-new",
          ...extraConfigArgs,
          validHost,
          "sh -s",
        ];

        const command = ChildProcess.make("ssh", args, {
          stdin: Stream.make(new TextEncoder().encode(remoteScript)),
        });
        const handle = yield* spawner.spawn(command).pipe(
          Effect.mapError(
            (cause) =>
              new CloudHostError({
                reason: "ssh_failed",
                message: `Could not launch ssh for ${validHost}.`,
                cause,
              }),
          ),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.timeoutOption(timeout),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new CloudHostError({
                    reason: "ssh_failed",
                    message: `SSH command to ${validHost} timed out.`,
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
          Effect.mapError((cause) =>
            isCloudHostError(cause)
              ? cause
              : new CloudHostError({
                  reason: "ssh_failed",
                  message: `SSH command to ${validHost} failed.`,
                  cause,
                }),
          ),
        );
        return { stdout, stderr, exitCode };
      }),
    );
  });

  const discoverSshHosts: CloudHostSshService["Service"]["discoverSshHosts"] = Effect.fn(
    "CloudHostSshService.discoverSshHosts",
  )(function* () {
    const discovered = yield* discoverSshConfigHosts(homeDir ? { homeDir } : {}).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new CloudHostError({
            reason: "ssh_failed",
            message: "Could not read SSH hosts from ~/.ssh/config.",
            cause,
          }),
      ),
    );
    return discovered.map((entry): CloudHostSshHost => ({
      alias: entry.alias,
      hostname: entry.hostname ?? null,
      user: entry.username ?? null,
      port: entry.port ?? null,
      source: entry.source,
    }));
  });

  const inspect: CloudHostSshService["Service"]["inspect"] = Effect.fn(
    "CloudHostSshService.inspect",
  )(function* (input) {
    const port = input.port ?? DEFAULT_PORT;
    const serviceName = input.serviceName ?? DEFAULT_SERVICE_NAME;
    const installDir = input.installDir ?? DEFAULT_INSTALL_DIR;
    const baseDir = input.baseDir ?? DEFAULT_BASE_DIR;

    const script = [
      "set +e",
      `PORT=${shellQuote(String(port))}`,
      `SVC=${shellQuote(serviceName)}`,
      `SRC=${shellQuote(installDir)}`,
      `BASE=${shellQuote(baseDir)}`,
      'echo "MEM_OS=$(uname -s 2>/dev/null)"',
      'echo "MEM_ARCH=$(uname -m 2>/dev/null)"',
      'echo "MEM_SSH_USER=$(whoami 2>/dev/null)"',
      'NODE_BIN=""',
      "if [ -x /opt/mem/node/bin/node ]; then NODE_BIN=/opt/mem/node/bin/node; elif command -v node >/dev/null 2>&1; then NODE_BIN=$(command -v node); fi",
      'echo "MEM_NODE_PATH=$NODE_BIN"',
      'if [ -n "$NODE_BIN" ]; then echo "MEM_NODE_VERSION=$("$NODE_BIN" -v 2>/dev/null)"; fi',
      'SVC_STATUS="not_installed"',
      "if command -v systemctl >/dev/null 2>&1; then",
      '  if systemctl is-active --quiet "$SVC" 2>/dev/null; then SVC_STATUS="running";',
      '  elif systemctl list-unit-files "$SVC.service" 2>/dev/null | grep -q "$SVC.service"; then SVC_STATUS="stopped"; fi',
      "fi",
      'DESC=""',
      'if command -v curl >/dev/null 2>&1; then DESC=$(curl -fsS --max-time 3 "http://127.0.0.1:$PORT/.well-known/t3/environment" 2>/dev/null); fi',
      'if [ -n "$DESC" ] && [ "$SVC_STATUS" = "not_installed" ]; then SVC_STATUS="running"; fi',
      'echo "MEM_SERVICE_STATUS=$SVC_STATUS"',
      'echo "MEM_DESCRIPTOR_JSON=$DESC"',
      'if [ -d "$SRC/.git" ]; then',
      '  echo "MEM_GIT_COMMIT=$(git -c safe.directory="$SRC" -C "$SRC" rev-parse --short HEAD 2>/dev/null)"',
      '  echo "MEM_GIT_BRANCH=$(git -c safe.directory="$SRC" -C "$SRC" rev-parse --abbrev-ref HEAD 2>/dev/null)"',
      "fi",
      "TS_INSTALLED=0",
      'PUBLIC_URL=""',
      "if command -v tailscale >/dev/null 2>&1; then",
      "  TS_INSTALLED=1",
      '  PUBLIC_URL=$(tailscale serve status 2>/dev/null | grep -oE "https://[A-Za-z0-9._-]+(:[0-9]+)?" | head -n 1)',
      "fi",
      'echo "MEM_TAILSCALE_INSTALLED=$TS_INSTALLED"',
      'echo "MEM_PUBLIC_URL=$PUBLIC_URL"',
    ].join("\n");

    const result = yield* runSshScript(input.host, script, INSPECT_TIMEOUT);
    if (result.exitCode !== 0 && !result.stdout.includes("MEM_OS=")) {
      return yield* new CloudHostError({
        reason: "ssh_failed",
        message:
          result.stderr.trim() ||
          `Could not connect to ${input.host} over SSH (exit ${result.exitCode}).`,
      });
    }
    return parseInspectOutput(
      input.host,
      { port, serviceName, installDir, baseDir },
      result.stdout,
    );
  });

  const provision: CloudHostSshService["Service"]["provision"] = Effect.fn(
    "CloudHostSshService.provision",
  )(function* (input) {
    const port = input.port ?? DEFAULT_PORT;
    const serviceName = input.serviceName ?? DEFAULT_SERVICE_NAME;
    const installDir = input.installDir ?? DEFAULT_INSTALL_DIR;
    const baseDir = input.baseDir ?? DEFAULT_BASE_DIR;
    const branch = input.branch ?? DEFAULT_BRANCH;
    const pairingLabel = input.pairingLabel ?? "Cloud client";

    const before = yield* inspect({
      host: input.host,
      port,
      serviceName,
      installDir,
      baseDir,
    });

    if (input.action === "connect" && before.serviceStatus === "not_installed") {
      return yield* new CloudHostError({
        reason: "not_installed",
        message: `Mem is not installed on ${input.host}. Choose Install instead.`,
      });
    }
    if (input.action === "update" && before.serviceStatus === "not_installed") {
      return yield* new CloudHostError({
        reason: "not_installed",
        message: `Mem is not installed at ${installDir} on ${input.host}. Choose Install instead.`,
      });
    }

    const commonHeader = [
      "set -eu",
      'export PATH="/opt/mem/node/bin:$HOME/.local/share/pnpm:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
      `PORT=${shellQuote(String(port))}`,
      `SVC=${shellQuote(serviceName)}`,
      `SRC=${shellQuote(installDir)}`,
      `BASE=${shellQuote(baseDir)}`,
      `BRANCH=${shellQuote(branch)}`,
      `PAIR_LABEL=${shellQuote(pairingLabel)}`,
      'RUN_AS_MEM() { if [ "$(id -u)" -eq 0 ] && id -u mem >/dev/null 2>&1 && { [ ! -e "$BASE" ] || [ "$(stat -c %U "$BASE" 2>/dev/null)" = "mem" ]; }; then sudo -iu mem env PATH="/opt/mem/node/bin:/home/mem/.local/share/pnpm:/home/mem/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH" sh -c "$1"; else sh -c "$1"; fi; }',
    ];

    const actionLines: Array<string> = [];
    if (input.action === "connect") {
      actionLines.push(
        'if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files "$SVC.service" 2>/dev/null | grep -q "$SVC.service"; then',
        '  if ! systemctl is-active --quiet "$SVC"; then systemctl start "$SVC"; fi',
        "fi",
      );
    } else if (input.action === "update") {
      actionLines.push(
        `RUN_AS_MEM ${shellQuote(`cd ${shellQuote(installDir)} && git fetch --all --prune && git checkout ${shellQuote(branch)} && git pull --ff-only && pnpm install --frozen-lockfile && pnpm exec vp run --filter t3 build`)}`,
        'if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files "$SVC.service" 2>/dev/null | grep -q "$SVC.service"; then',
        '  systemctl restart "$SVC"',
        "fi",
      );
    } else {
      // Fresh install following docs/operations/cloud-host.md
      const repoUrl = input.repoUrl ?? "";
      if (repoUrl.length === 0) {
        return yield* new CloudHostError({
          reason: "install_failed",
          message: "A git repository URL is required for a fresh VDS install (pass repoUrl).",
        });
      }
      actionLines.push(
        `REPO_URL=${shellQuote(repoUrl)}`,
        'if [ "$(id -u)" -eq 0 ] && ! id -u mem >/dev/null 2>&1; then useradd -m -s /bin/bash mem; fi',
        "if ! command -v node >/dev/null 2>&1; then",
        '  echo "Node.js is not installed on this host. Install Node 24+ (or /opt/mem/node) first." >&2',
        "  exit 1",
        "fi",
        'mkdir -p "$(dirname "$SRC")" "$BASE"',
        'if [ "$(id -u)" -eq 0 ] && id -u mem >/dev/null 2>&1; then chown -R mem:mem "$(dirname "$SRC")" "$BASE"; fi',
        `if [ ! -d "$SRC/.git" ]; then RUN_AS_MEM ${shellQuote(`git clone --branch ${shellQuote(branch)} ${shellQuote(repoUrl)} ${shellQuote(installDir)}`)}; else RUN_AS_MEM ${shellQuote(`cd ${shellQuote(installDir)} && git fetch --all --prune && git checkout ${shellQuote(branch)} && git pull --ff-only`)}; fi`,
        `RUN_AS_MEM ${shellQuote(`cd ${shellQuote(installDir)} && pnpm install --frozen-lockfile && pnpm exec vp run --filter t3 build`)}`,
        "NODE_BIN=$(command -v node)",
        'if [ "$(id -u)" -eq 0 ] && command -v systemctl >/dev/null 2>&1; then',
        '  cat > "/etc/systemd/system/$SVC.service" <<UNIT',
        "[Unit]",
        "Description=Mem server",
        "After=network-online.target",
        "Wants=network-online.target",
        "",
        "[Service]",
        "Type=simple",
        "User=mem",
        `WorkingDirectory=${installDir}`,
        `EnvironmentFile=-${baseDir}/provider.env`,
        `ExecStart=\${NODE_BIN} ${installDir}/apps/server/dist/bin.mjs serve --base-dir ${baseDir} --host 127.0.0.1 --port ${port} --no-browser`,
        "Restart=always",
        "RestartSec=3",
        "MemoryHigh=6G",
        "MemoryMax=8G",
        "",
        "[Install]",
        "WantedBy=multi-user.target",
        "UNIT",
        "  systemctl daemon-reload",
        '  systemctl enable --now "$SVC"',
        "fi",
        'if command -v tailscale >/dev/null 2>&1 && [ "$PORT" = "3773" ]; then',
        '  tailscale serve --bg --https=443 "http://127.0.0.1:$PORT" >/dev/null 2>&1 || true',
        "fi",
      );
    }

    const waitAndPairLines = [
      "READY=0",
      "for i in $(seq 1 30); do",
      '  if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/.well-known/t3/environment" >/dev/null 2>&1; then READY=1; break; fi',
      "  sleep 1",
      "done",
      'if [ "$READY" -ne 1 ]; then echo "Mem server did not become ready on 127.0.0.1:$PORT." >&2; exit 1; fi',
      'PAIR_OUT=""',
      `if ! PAIR_OUT=$(RUN_AS_MEM ${shellQuote(`node ${shellQuote(`${installDir}/apps/server/dist/bin.mjs`)} pair --ttl 1h --label ${shellQuote(pairingLabel)} --base-dir ${shellQuote(baseDir)}`)} 2>&1); then`,
      '  echo "Mem pair CLI failed:" >&2',
      '  printf "%s\n" "$PAIR_OUT" >&2',
      "  exit 1",
      "fi",
      'PAIR_URL=$(printf "%s\n" "$PAIR_OUT" | grep -oE "https?://[^[:space:]]+/pair#token=[^[:space:]]+" | head -n 1 || true)',
      'if [ -z "$PAIR_URL" ]; then echo "Could not mint pairing URL from Mem CLI output." >&2; printf "%s\n" "$PAIR_OUT" >&2; exit 1; fi',
      'echo "MEM_PAIR_URL=$PAIR_URL"',
      'if [ -d "$SRC/.git" ]; then echo "MEM_GIT_COMMIT=$(git -c safe.directory="$SRC" -C "$SRC" rev-parse --short HEAD 2>/dev/null || true)"; fi',
      'DESC=$(curl -fsS --max-time 3 "http://127.0.0.1:$PORT/.well-known/t3/environment" 2>/dev/null || true)',
      'echo "MEM_DESCRIPTOR_JSON=$DESC"',
      'TS_URL=""',
      'if command -v tailscale >/dev/null 2>&1; then TS_URL=$(tailscale serve status 2>/dev/null | grep -oE "https://[A-Za-z0-9._-]+(:[0-9]+)?" | head -n 1 || true); fi',
      'echo "MEM_PUBLIC_URL=$TS_URL"',
    ];

    const script = [...commonHeader, ...actionLines, ...waitAndPairLines].join("\n");
    const result = yield* runSshScript(input.host, script, PROVISION_TIMEOUT);
    if (result.exitCode !== 0) {
      const reason =
        input.action === "install"
          ? "install_failed"
          : input.action === "update"
            ? "update_failed"
            : "pairing_failed";
      return yield* new CloudHostError({
        reason,
        message:
          result.stderr.trim() ||
          result.stdout.trim() ||
          `Provisioning (${input.action}) failed on ${input.host} (exit ${result.exitCode}).`,
      });
    }

    const kv = new Map<string, string>();
    for (const line of result.stdout.split(/\r?\n/u)) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      if (key.startsWith("MEM_")) kv.set(key, line.slice(idx + 1).trim());
    }

    const rawPairUrl = kv.get("MEM_PAIR_URL");
    if (!rawPairUrl) {
      return yield* new CloudHostError({
        reason: "pairing_failed",
        message: `Connected to ${input.host}, but no pairing link was returned.`,
      });
    }

    const resolvedPublicUrl =
      input.publicUrl?.trim() ||
      kv.get("MEM_PUBLIC_URL") ||
      before.publicUrl ||
      URL.parse(rawPairUrl)?.origin ||
      `http://127.0.0.1:${port}`;

    const pairingUrl = rewritePairingUrlOrigin(rawPairUrl, resolvedPublicUrl);
    const descJson = kv.get("MEM_DESCRIPTOR_JSON") ?? "";
    const descriptor =
      descJson.length > 0 ? Option.getOrUndefined(decodeDescriptorSummary(descJson)) : undefined;
    const gitCommit = kv.get("MEM_GIT_COMMIT") || before.gitCommit;

    return {
      action: input.action,
      host: input.host,
      publicUrl: resolvedPublicUrl,
      pairingUrl,
      environmentId: descriptor?.environmentId ?? before.environmentId,
      environmentLabel: descriptor?.label ?? before.environmentLabel,
      gitCommit: gitCommit ?? null,
      detail:
        input.action === "connect"
          ? `Connected to ${input.host} and minted a pairing link.`
          : input.action === "update"
            ? `Updated Mem on ${input.host}${gitCommit ? ` (${gitCommit})` : ""} and minted a pairing link.`
            : `Installed Mem on ${input.host}${gitCommit ? ` (${gitCommit})` : ""} and minted a pairing link.`,
    };
  });

  return CloudHostSshService.of({ discoverSshHosts, inspect, provision });
});

export const layer = Layer.effect(CloudHostSshService, make);

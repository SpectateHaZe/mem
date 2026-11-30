import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CloudHostSshHost = Schema.Struct({
  alias: TrimmedNonEmptyString,
  hostname: Schema.NullOr(Schema.String),
  user: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
  source: Schema.Literals(["ssh-config", "known-hosts"]),
});
export type CloudHostSshHost = typeof CloudHostSshHost.Type;

export const CloudHostDiscoverSshResult = Schema.Struct({
  hosts: Schema.Array(CloudHostSshHost),
});
export type CloudHostDiscoverSshResult = typeof CloudHostDiscoverSshResult.Type;

export const CloudHostServiceStatus = Schema.Literals(["running", "stopped", "not_installed"]);
export type CloudHostServiceStatus = typeof CloudHostServiceStatus.Type;

export const CloudHostInspectInput = Schema.Struct({
  /** SSH host alias from ~/.ssh/config or user@host destination. */
  host: TrimmedNonEmptyString,
  port: Schema.optionalKey(Schema.Number),
  serviceName: Schema.optionalKey(TrimmedNonEmptyString),
  installDir: Schema.optionalKey(TrimmedNonEmptyString),
  baseDir: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CloudHostInspectInput = typeof CloudHostInspectInput.Type;

export const CloudHostInspectResult = Schema.Struct({
  host: TrimmedNonEmptyString,
  reachable: Schema.Boolean,
  os: Schema.NullOr(Schema.String),
  arch: Schema.NullOr(Schema.String),
  sshUser: Schema.NullOr(Schema.String),
  serviceStatus: CloudHostServiceStatus,
  serviceName: Schema.String,
  port: Schema.Number,
  installDir: Schema.String,
  baseDir: Schema.String,
  nodePath: Schema.NullOr(Schema.String),
  nodeVersion: Schema.NullOr(Schema.String),
  gitCommit: Schema.NullOr(Schema.String),
  gitBranch: Schema.NullOr(Schema.String),
  publicUrl: Schema.NullOr(Schema.String),
  environmentId: Schema.NullOr(EnvironmentId),
  environmentLabel: Schema.NullOr(Schema.String),
  tailscaleInstalled: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
});
export type CloudHostInspectResult = typeof CloudHostInspectResult.Type;

export const CloudHostProvisionAction = Schema.Literals(["connect", "update", "install"]);
export type CloudHostProvisionAction = typeof CloudHostProvisionAction.Type;

export const CloudHostProvisionInput = Schema.Struct({
  host: TrimmedNonEmptyString,
  action: CloudHostProvisionAction,
  port: Schema.optionalKey(Schema.Number),
  serviceName: Schema.optionalKey(TrimmedNonEmptyString),
  installDir: Schema.optionalKey(TrimmedNonEmptyString),
  baseDir: Schema.optionalKey(TrimmedNonEmptyString),
  repoUrl: Schema.optionalKey(TrimmedNonEmptyString),
  branch: Schema.optionalKey(TrimmedNonEmptyString),
  publicUrl: Schema.optionalKey(TrimmedNonEmptyString),
  /** Label for the one-time pairing session minted on the VDS. */
  pairingLabel: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CloudHostProvisionInput = typeof CloudHostProvisionInput.Type;

export const CloudHostProvisionResult = Schema.Struct({
  action: CloudHostProvisionAction,
  host: TrimmedNonEmptyString,
  publicUrl: TrimmedNonEmptyString,
  pairingUrl: TrimmedNonEmptyString,
  environmentId: Schema.NullOr(EnvironmentId),
  environmentLabel: Schema.NullOr(Schema.String),
  gitCommit: Schema.NullOr(Schema.String),
  detail: Schema.String,
});
export type CloudHostProvisionResult = typeof CloudHostProvisionResult.Type;

export const CloudHostErrorReason = Schema.Literals([
  "invalid_host",
  "ssh_failed",
  "not_installed",
  "install_failed",
  "update_failed",
  "pairing_failed",
  "not_reachable",
]);
export type CloudHostErrorReason = typeof CloudHostErrorReason.Type;

export class CloudHostError extends Schema.TaggedError<CloudHostError>()("CloudHostError", {
  reason: CloudHostErrorReason,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** Payload for `POST /api/peer/workspace-sync/import` over a peer link. */
export const PeerWorkspaceSyncImportInput = Schema.Struct({
  /** Existing project on this peer, or omitted to auto-provision a synced mirror project. */
  projectId: Schema.optionalKey(ProjectId),
  /** Title for an auto-provisioned mirror project when `projectId` is omitted. */
  projectTitle: Schema.optionalKey(TrimmedNonEmptyString),
  /** Stable repository key used to locate/reuse a synced mirror directory. */
  repositoryKey: Schema.optionalKey(TrimmedNonEmptyString),
  commit: TrimmedNonEmptyString,
  ref: TrimmedNonEmptyString,
  /** Base64 git bundle, or empty string when the commit is already reachable via remotes. */
  bundle: Schema.String,
});
export type PeerWorkspaceSyncImportInput = typeof PeerWorkspaceSyncImportInput.Type;

export const PeerWorkspaceSyncImportResult = Schema.Struct({
  projectId: ProjectId,
  commit: TrimmedNonEmptyString,
  needsFullBundle: Schema.optionalKey(Schema.Boolean),
});
export type PeerWorkspaceSyncImportResult = typeof PeerWorkspaceSyncImportResult.Type;

/** Payload for `POST /api/peer/workspace-sync/diff` over a peer link. */
export const PeerWorkspaceSyncDiffInput = Schema.Struct({
  threadId: ThreadId,
  base: TrimmedNonEmptyString,
});
export type PeerWorkspaceSyncDiffInput = typeof PeerWorkspaceSyncDiffInput.Type;

export const PeerWorkspaceSyncDiffResult = Schema.Struct({
  patch: Schema.String,
  files: Schema.Array(Schema.String),
});
export type PeerWorkspaceSyncDiffResult = typeof PeerWorkspaceSyncDiffResult.Type;

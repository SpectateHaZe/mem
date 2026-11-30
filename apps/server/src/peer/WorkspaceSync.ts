import { CheckpointRef, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

/** Hidden refs that keep sync snapshots alive, and their objects out of `git gc`. */
const SYNC_REF_PREFIX = "refs/mem/sync/";
/** A bundle or patch larger than this does not travel over a link in one call. */
const MAX_SYNC_BYTES = 48 * 1024 * 1024;
const GIT_TIMEOUT_MS = 5 * 60 * 1_000;

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

/**
 * Moves a thread's files to another machine and its changes back, with git:
 * a snapshot commit of the working tree goes there as a bundle of what that
 * machine's remotes do not already hold (or a full bundle when needed), and
 * the work comes back as a binary diff from that snapshot, applied three-way here.
 */
export class WorkspaceSync extends Context.Service<
  WorkspaceSync,
  {
    /** Snapshots `cwd` (tracked and untracked, honoring .gitignore) and bundles it. */
    readonly exportSnapshot: (
      cwd: string,
      options?: { readonly full?: boolean },
    ) => Effect.Effect<
      { readonly commit: string; readonly ref: string; readonly bundle: string },
      OrchestratorMcpFailure
    >;
    /**
     * Fetches a bundle from `exportSnapshot` into the repository at `cwd`.
     * Returns `{ needsFullBundle: true }` when an incremental bundle lacks prerequisite commits here.
     */
    readonly importSnapshot: (
      cwd: string,
      input: { readonly commit: string; readonly ref: string; readonly bundle: string },
    ) => Effect.Effect<{ readonly needsFullBundle?: boolean }, OrchestratorMcpFailure>;
    /** Ensures a git repository exists at `dir` for receiving synced snapshots. */
    readonly ensureMirrorRepository: (dir: string) => Effect.Effect<void, OrchestratorMcpFailure>;
    /** The changes in `cwd` since `base`, as a binary patch, and the paths they touch. */
    readonly diffSince: (
      cwd: string,
      base: string,
    ) => Effect.Effect<
      { readonly patch: string; readonly files: ReadonlyArray<string> },
      OrchestratorMcpFailure
    >;
    /** Applies a `diffSince` patch in `cwd`; says what happened, and where a failed patch was kept. */
    readonly applyPatch: (
      cwd: string,
      patch: string,
    ) => Effect.Effect<
      { readonly applied: boolean; readonly detail: string },
      OrchestratorMcpFailure
    >;
  }
>()("t3/peer/WorkspaceSync") {}

const make = Effect.gen(function* () {
  const vcs = yield* VcsProcess.VcsProcess;
  const checkpoints = yield* CheckpointStore.CheckpointStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const git = (cwd: string, args: ReadonlyArray<string>, allowNonZeroExit = false) =>
    vcs
      .run({
        operation: "WorkspaceSync.git",
        command: "git",
        cwd,
        args,
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: MAX_SYNC_BYTES,
        allowNonZeroExit,
      })
      .pipe(Effect.mapError((error) => failure(`git ${args[0]} failed: ${error.message}`)));

  const withTempFile = <A>(
    use: (file: string) => Effect.Effect<A, OrchestratorMcpFailure | PlatformError.PlatformError>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "mem-sync-" });
        return yield* use(path.join(dir, "payload"));
      }),
    ).pipe(
      Effect.mapError((error) => (error._tag === "PlatformError" ? failure(error.message) : error)),
    );

  const snapshot = Effect.fn("WorkspaceSync.snapshot")(function* (cwd: string) {
    const ref = `${SYNC_REF_PREFIX}${yield* random.uuidV4()}`;
    yield* checkpoints
      .captureCheckpoint({ cwd, checkpointRef: CheckpointRef.make(ref) })
      .pipe(Effect.mapError((error) => failure(`Could not snapshot ${cwd}: ${error.message}`)));
    const commit = (yield* git(cwd, ["rev-parse", ref])).stdout.trim();
    return { ref, commit };
  });

  const exportSnapshot: WorkspaceSync["Service"]["exportSnapshot"] = Effect.fn(
    "WorkspaceSync.exportSnapshot",
  )(function* (cwd, options) {
    const { ref, commit } = yield* snapshot(cwd);
    const full = options?.full === true;
    const bundle = yield* withTempFile((file) =>
      Effect.gen(function* () {
        const args = full
          ? ["bundle", "create", file, ref]
          : // What the remotes hold, the other machine fetches from them itself.
            ["bundle", "create", file, ref, "--not", "--remotes"];
        const created = yield* git(cwd, args, !full);
        if (!full && created.exitCode !== 0) {
          if (created.stderr.includes("Refusing to create empty bundle")) {
            return "";
          }
          return yield* failure(`git bundle failed: ${created.stderr.trim()}`);
        }
        const bytes = yield* fileSystem.readFile(file);
        if (bytes.byteLength > MAX_SYNC_BYTES) {
          return yield* failure(
            `The snapshot is ${Math.round(bytes.byteLength / 1e6)} MB, over the ${MAX_SYNC_BYTES / 1e6} MB a link carries. Push large history first or add build output to .gitignore.`,
          );
        }
        return Base64.encode(bytes);
      }),
    );
    return { commit, ref, bundle };
  });

  const hasCommit = (cwd: string, commit: string) =>
    git(cwd, ["cat-file", "-e", `${commit}^{commit}`], true).pipe(
      Effect.map((result) => result.exitCode === 0),
    );

  const ensureMirrorRepository: WorkspaceSync["Service"]["ensureMirrorRepository"] = Effect.fn(
    "WorkspaceSync.ensureMirrorRepository",
  )(function* (dir) {
    yield* fileSystem
      .makeDirectory(dir, { recursive: true })
      .pipe(Effect.catchTags({ PlatformError: (error) => Effect.fail(failure(error.message)) }));
    // Its own repository, never one it happens to sit inside, such as a checkout holding the Mem home.
    const ownRepository = yield* fileSystem
      .exists(path.join(dir, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!ownRepository) {
      yield* git(dir, ["init", "--quiet"]);
    }
  });

  const importSnapshot: WorkspaceSync["Service"]["importSnapshot"] = Effect.fn(
    "WorkspaceSync.importSnapshot",
  )(function* (cwd, input) {
    if (!input.ref.startsWith(SYNC_REF_PREFIX)) return yield* failure("Not a sync ref.");
    if (yield* hasCommit(cwd, input.commit)) return {};
    if (input.bundle.length === 0) {
      yield* git(cwd, ["fetch", "--all", "--no-tags", "--quiet"], true);
      if (yield* hasCommit(cwd, input.commit)) return {};
      return { needsFullBundle: true };
    }
    const bytes = Base64.decode(input.bundle);
    if (bytes._tag === "Failure") return yield* failure("The bundle is not base64.");
    const needsFull = yield* withTempFile((file) =>
      Effect.gen(function* () {
        yield* fileSystem.writeFile(file, bytes.success);
        const fetchBundle = () =>
          git(cwd, ["fetch", "--no-tags", file, `+${input.ref}:${input.ref}`], true);
        let fetched = yield* fetchBundle();
        if (fetched.exitCode !== 0) {
          // The bundle leaves out what the remotes hold; this machine may not have fetched it yet.
          yield* git(cwd, ["fetch", "--all", "--no-tags", "--quiet"], true);
          fetched = yield* fetchBundle();
        }
        if (fetched.exitCode !== 0) {
          const stderr = fetched.stderr.trim();
          if (
            stderr.includes("Repository lacks these prerequisite commits") ||
            stderr.includes("thin pack") ||
            stderr.includes("did not send all necessary objects")
          ) {
            return true;
          }
          return yield* failure(`Could not receive the files: ${stderr}`);
        }
        return false;
      }),
    );
    if (needsFull) return { needsFullBundle: true };
    if (!(yield* hasCommit(cwd, input.commit))) {
      return yield* failure("The bundle did not carry the snapshot commit.");
    }
    return {};
  });

  const diffSince: WorkspaceSync["Service"]["diffSince"] = Effect.fn("WorkspaceSync.diffSince")(
    function* (cwd, base) {
      const { commit } = yield* snapshot(cwd);
      const names = yield* git(cwd, ["diff", "--name-only", "-z", base, commit]);
      const files = names.stdout.split("\0").filter((name) => name.length > 0);
      if (files.length === 0) return { patch: "", files };
      const patch = yield* git(cwd, ["diff", "--binary", "--full-index", base, commit]);
      if (patch.stdoutTruncated) {
        return yield* failure(
          `The changes are over the ${MAX_SYNC_BYTES / 1e6} MB a link carries.`,
        );
      }
      return { patch: patch.stdout, files };
    },
  );

  const applyPatch: WorkspaceSync["Service"]["applyPatch"] = Effect.fn("WorkspaceSync.applyPatch")(
    function* (cwd, patch) {
      if (patch.length === 0) return { applied: true, detail: "No files changed." };
      return yield* withTempFile((file) =>
        Effect.gen(function* () {
          yield* fileSystem.writeFileString(file, patch);
          const plain = yield* git(cwd, ["apply", "--whitespace=nowarn", file], true);
          if (plain.exitCode === 0) return { applied: true, detail: "Applied." };
          // The files here moved on meanwhile; the snapshot base lets git merge.
          const merged = yield* git(cwd, ["apply", "--3way", "--whitespace=nowarn", file], true);
          if (merged.exitCode === 0) {
            return { applied: true, detail: "Applied with a three-way merge." };
          }
          const gitDir = (yield* git(cwd, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
          const kept = path.join(gitDir, `mem-sync-${yield* random.uuidV4()}.patch`);
          yield* fileSystem.writeFileString(kept, patch);
          // A three-way apply that conflicts still writes the files that merged, with markers.
          return {
            applied: false,
            detail: `Not cleanly applied: ${merged.stderr.trim() || "conflict"}. Conflicting files have merge markers; the whole patch is kept at ${kept}.`,
          };
        }),
      );
    },
  );

  return WorkspaceSync.of({
    exportSnapshot,
    importSnapshot,
    ensureMirrorRepository,
    diffSince,
    applyPatch,
  });
});

export const layer = Layer.effect(WorkspaceSync, make);

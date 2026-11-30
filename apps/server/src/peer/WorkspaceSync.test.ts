import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceSync from "./WorkspaceSync.ts";

const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-workspace-sync-test-",
});
const layerVcsProcess = VcsProcess.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerVcsDriver = VcsDriverRegistry.layer.pipe(Layer.provide(layerVcsProcess));
const layerCheckpointStore = CheckpointStore.layer.pipe(
  Layer.provideMerge(layerVcsDriver),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = WorkspaceSync.layer.pipe(
  Layer.provideMerge(layerCheckpointStore),
  Layer.provideMerge(layerVcsProcess),
  Layer.provideMerge(layerVcsDriver),
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(VcsProcess.VcsProcess, (vcs) =>
    vcs.run({
      operation: "WorkspaceSync.test.git",
      command: "git",
      cwd,
      args,
    }),
  );

const initRepo = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* runGit(dir, ["init", "-b", "main"]);
    yield* runGit(dir, ["config", "user.email", "test@example.com"]);
    yield* runGit(dir, ["config", "user.name", "Test"]);
    yield* fs.writeFileString(path.join(dir, "README.md"), "hello\nline2\nline3\n");
    yield* fs.writeFileString(path.join(dir, ".gitignore"), "ignored.log\n");
    yield* runGit(dir, ["add", "."]);
    yield* runGit(dir, ["commit", "-m", "initial"]);
  });

it.layer(layerTest, { excludeTestServices: true })("WorkspaceSync", (it) => {
  it.effect(
    "snapshots tracked and untracked files, syncs to a mirror repo, and applies changes back",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sync = yield* WorkspaceSync.WorkspaceSync;

          const root = yield* fs.makeTempDirectoryScoped({ prefix: "mem-ws-sync-" });
          const vdsRepo = path.join(root, "vds");
          const pcMirror = path.join(root, "pc-mirror");
          const pcWorktree = path.join(root, "pc-worktree");

          yield* initRepo(vdsRepo);
          // Uncommitted edit + untracked file + ignored file on VDS
          yield* fs.writeFileString(
            path.join(vdsRepo, "README.md"),
            "hello from vds\nline2\nline3\n",
          );
          yield* fs.writeFileString(path.join(vdsRepo, "notes.txt"), "untracked on vds\n");
          yield* fs.writeFileString(path.join(vdsRepo, "ignored.log"), "should not sync\n");

          const snapshot = yield* sync.exportSnapshot(vdsRepo, { full: true });
          expect(snapshot.bundle.length).toBeGreaterThan(0);

          // PC has no repo yet: provision a mirror and import the full snapshot
          yield* sync.ensureMirrorRepository(pcMirror);
          const imported = yield* sync.importSnapshot(pcMirror, snapshot);
          expect(imported.needsFullBundle).toBeUndefined();

          // Check out a worktree at the snapshot commit on PC
          yield* runGit(pcMirror, ["worktree", "add", "--detach", pcWorktree, snapshot.commit]);
          expect(yield* fs.readFileString(path.join(pcWorktree, "README.md"))).toBe(
            "hello from vds\nline2\nline3\n",
          );
          expect(yield* fs.readFileString(path.join(pcWorktree, "notes.txt"))).toBe(
            "untracked on vds\n",
          );
          expect(yield* fs.exists(path.join(pcWorktree, "ignored.log"))).toBe(false);

          // Heavy task on PC edits a file and creates a new binary artifact
          yield* fs.writeFileString(
            path.join(pcWorktree, "README.md"),
            "built on pc\nline2\nline3\n",
          );
          yield* fs.writeFile(
            path.join(pcWorktree, "output.bin"),
            new Uint8Array([0, 1, 2, 255, 42]),
          );

          const diff = yield* sync.diffSince(pcWorktree, snapshot.commit);
          expect(diff.files).toEqual(["README.md", "output.bin"]);
          expect(diff.patch.length).toBeGreaterThan(0);

          const applied = yield* sync.applyPatch(vdsRepo, diff.patch);
          expect(applied.applied).toBe(true);
          expect(yield* fs.readFileString(path.join(vdsRepo, "README.md"))).toBe(
            "built on pc\nline2\nline3\n",
          );
          expect([...(yield* fs.readFile(path.join(vdsRepo, "output.bin")))]).toEqual([
            0, 1, 2, 255, 42,
          ]);
        }),
      ),
  );

  it.effect(
    "requests a full bundle when an incremental bundle lacks prerequisite commits on the peer",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sync = yield* WorkspaceSync.WorkspaceSync;

          const root = yield* fs.makeTempDirectoryScoped({ prefix: "mem-ws-inc-" });
          const bareOrigin = path.join(root, "origin.git");
          const vdsRepo = path.join(root, "vds");
          const pcMirror = path.join(root, "pc-mirror");

          yield* fs.makeDirectory(bareOrigin, { recursive: true });
          yield* runGit(bareOrigin, ["init", "--bare", "-b", "main"]);
          yield* initRepo(vdsRepo);
          yield* runGit(vdsRepo, ["remote", "add", "origin", bareOrigin]);
          yield* runGit(vdsRepo, ["push", "-u", "origin", "main"]);
          yield* fs.writeFileString(path.join(vdsRepo, "README.md"), "local change\n");

          // Incremental export excludes origin/main
          const incremental = yield* sync.exportSnapshot(vdsRepo);
          yield* sync.ensureMirrorRepository(pcMirror);
          const firstImport = yield* sync.importSnapshot(pcMirror, incremental);
          expect(firstImport.needsFullBundle).toBe(true);

          // Retry with full bundle succeeds cleanly
          const full = yield* sync.exportSnapshot(vdsRepo, { full: true });
          const secondImport = yield* sync.importSnapshot(pcMirror, full);
          expect(secondImport.needsFullBundle).toBeUndefined();
        }),
      ),
  );

  it.effect("gives a mirror inside another checkout its own repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sync = yield* WorkspaceSync.WorkspaceSync;

        const root = yield* fs.makeTempDirectoryScoped({ prefix: "mem-ws-nested-" });
        const outer = path.join(root, "outer");
        yield* initRepo(outer);
        const mirror = path.join(outer, "home", "workspace-sync", "slug");
        yield* sync.ensureMirrorRepository(mirror);
        const topLevel = yield* runGit(mirror, ["rev-parse", "--show-toplevel"]);
        expect(yield* fs.realPath(topLevel.stdout.trim())).toBe(yield* fs.realPath(mirror));
      }),
    ),
  );

  it.effect("three-way merges non-overlapping edits and preserves a patch file on conflict", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sync = yield* WorkspaceSync.WorkspaceSync;

        const root = yield* fs.makeTempDirectoryScoped({ prefix: "mem-ws-merge-" });
        const vdsRepo = path.join(root, "vds");
        const pcMirror = path.join(root, "pc-mirror");
        const pcWorktree = path.join(root, "pc-worktree");

        yield* initRepo(vdsRepo);
        yield* fs.writeFileString(
          path.join(vdsRepo, "README.md"),
          "line1\nline2\nline3\nline4\nline5\nline6\n",
        );
        yield* runGit(vdsRepo, ["add", "README.md"]);
        yield* runGit(vdsRepo, ["commit", "-m", "six lines"]);

        const snapshot = yield* sync.exportSnapshot(vdsRepo, { full: true });
        yield* sync.ensureMirrorRepository(pcMirror);
        yield* sync.importSnapshot(pcMirror, snapshot);
        yield* runGit(pcMirror, ["worktree", "add", "--detach", pcWorktree, snapshot.commit]);

        // VDS edits line 1 while PC edits line 6 -> clean 3-way merge
        yield* fs.writeFileString(
          path.join(vdsRepo, "README.md"),
          "vds-line1\nline2\nline3\nline4\nline5\nline6\n",
        );
        yield* fs.writeFileString(
          path.join(pcWorktree, "README.md"),
          "line1\nline2\nline3\nline4\nline5\npc-line6\n",
        );
        const mergeDiff = yield* sync.diffSince(pcWorktree, snapshot.commit);
        const merged = yield* sync.applyPatch(vdsRepo, mergeDiff.patch);
        expect(merged.applied).toBe(true);
        expect(yield* fs.readFileString(path.join(vdsRepo, "README.md"))).toBe(
          "vds-line1\nline2\nline3\nline4\nline5\npc-line6\n",
        );

        // Both sides edit line 1 -> conflict keeps patch file
        yield* fs.writeFileString(
          path.join(pcWorktree, "README.md"),
          "pc-conflict\nline2\nline3\nline4\nline5\nline6\n",
        );
        const conflictDiff = yield* sync.diffSince(pcWorktree, snapshot.commit);
        const conflicted = yield* sync.applyPatch(vdsRepo, conflictDiff.patch);
        expect(conflicted.applied).toBe(false);
        expect(conflicted.detail).toContain(".patch");
      }),
    ),
  );
});

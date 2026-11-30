import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentHttpApi, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment } from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as PeerWorkspaceSyncHttp from "./PeerWorkspaceSyncHttp.ts";
import * as WorkspaceSync from "./WorkspaceSync.ts";
import { PeerWorkspaceSyncDiffResult, PeerWorkspaceSyncImportResult } from "@t3tools/contracts";

class PeerSyncTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth) {}

const vds = descriptorOf("environment-vds", "VDS");
const pc = descriptorOf("environment-pc", "PC");

const layerGitTools = WorkspaceSync.layer.pipe(
  Layer.provideMerge(
    CheckpointStore.layer.pipe(
      Layer.provideMerge(
        VcsDriverRegistry.layer.pipe(
          Layer.provideMerge(
            VcsProcess.layer.pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
      ),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(VcsProcess.VcsProcess, (vcs) =>
    vcs.run({ operation: "PeerWorkspaceSyncHttp.test.git", command: "git", cwd, args }),
  );

it.live("authenticates peer sync HTTP routes, provisions a mirror project, and diffs back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sync = yield* WorkspaceSync.WorkspaceSync;

      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mem-peer-sync-http-" });
      const vdsRepo = path.join(root, "vds-repo");
      const pcWorktree = path.join(root, "pc-worktree");
      yield* fs.makeDirectory(vdsRepo, { recursive: true });
      yield* runGit(vdsRepo, ["init", "-b", "main"]);
      yield* runGit(vdsRepo, ["config", "user.email", "test@example.com"]);
      yield* runGit(vdsRepo, ["config", "user.name", "Test"]);
      yield* fs.writeFileString(path.join(vdsRepo, "app.ts"), "export const x = 1;\n");
      yield* runGit(vdsRepo, ["add", "."]);
      yield* runGit(vdsRepo, ["commit", "-m", "init"]);
      yield* fs.writeFileString(path.join(vdsRepo, "app.ts"), "export const x = 2;\n");
      yield* fs.writeFileString(path.join(vdsRepo, "draft.txt"), "from vds\n");

      const registeredProjects = yield* Ref.make(
        new Map<ProjectId, { readonly id: ProjectId; readonly workspaceRoot: string }>(),
      );
      const remoteThreadId = ThreadId.make("thread:pc-compute");
      const linkSessionRef = yield* Ref.make("unknown");

      const authContext = yield* EnvironmentAuth.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true })),
        Layer.provide(Sqlite.layerMemory),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(ServerEnvironment.layerIdentity),
        Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "t3-peer-sync-pc-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.fresh,
        Layer.build,
      );

      const layerProjects = Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Ref.get(registeredProjects).pipe(
            Effect.map((map) => Option.fromNullishOr(map.get(id) as never)),
          ),
        getByWorkspaceRoot: (workspaceRoot) =>
          Ref.get(registeredProjects).pipe(
            Effect.map((map) =>
              Option.fromNullishOr(
                [...map.values()].find((p) => p.workspaceRoot === workspaceRoot) as never,
              ),
            ),
          ),
        bootstrap: (input) =>
          Ref.update(registeredProjects, (map) =>
            new Map(map).set(input.projectId, {
              id: input.projectId,
              workspaceRoot: input.workspaceRoot,
            }),
          ).pipe(
            Effect.as({
              project: { id: input.projectId, workspaceRoot: input.workspaceRoot } as never,
              created: true,
            }),
          ),
      });

      const layerThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: (threadId) =>
          Ref.get(linkSessionRef).pipe(
            Effect.map(
              (sessionId) =>
                ({
                  thread: {
                    id: threadId,
                    projectId: ProjectId.make("project:unused"),
                    worktreePath: pcWorktree,
                    linkOrigin: { sessionId, label: "VDS", access: "auto" as const },
                  },
                }) as never,
            ),
          ),
      });

      const layerPcServer = HttpRouter.serve(
        Layer.mergeAll(
          HttpApiBuilder.layer(PeerSyncTestApi).pipe(
            Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
            Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
            Layer.provide(AuthHttp.layerAuthenticatedAuth),
          ),
          PeerWorkspaceSyncHttp.layer.pipe(
            Layer.provide(McpOAuth.layerMcpClientAuthenticator),
            Layer.provide(layerProjects),
            Layer.provide(layerThreads),
            Layer.provide(layerGitTools),
          ),
        ).pipe(
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(pc.environmentId),
              getDescriptor: Effect.succeed(pc),
            }),
          ),
          Layer.provide(Layer.succeedContext(authContext)),
        ),
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest));

      const builtPc = yield* Layer.build(layerPcServer);
      const server = Context.get(builtPc, HttpServer.HttpServer);
      if (server.address._tag === "UnixPathAddress") {
        return yield* Effect.die("expected TCP address");
      }
      const pcUrl = `http://127.0.0.1:${server.address.port}`;

      // Unauthenticated request is rejected with 401
      const http = yield* HttpClient.HttpClient;
      const unauth = yield* http.post(
        `${pcUrl}${PeerWorkspaceSyncHttp.PEER_WORKSPACE_SYNC_IMPORT_PATH}`,
      );
      expect(unauth.status).toBe(401);

      // Link VDS -> PC via real OAuth pairing code
      const pcAuth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
      const pairing = yield* pcAuth.issuePairingCredential();
      const vdsLinking = yield* layerLinkingEnvironment(vds).pipe(Layer.build);
      const vdsLinks = Context.get(vdsLinking, PeerLinks.PeerLinks);
      const vdsPeerClient = Context.get(vdsLinking, PeerMcpClient.PeerMcpClient);
      yield* vdsLinks.link({
        url: pcUrl,
        pairingCode: pairing.credential,
        access: "auto",
      });
      const pcSessions = yield* pcAuth.listSessions();
      const linkedSession = pcSessions.find((s) => s.client.label?.startsWith("Mem · "))!;
      yield* Ref.set(linkSessionRef, linkedSession.sessionId);

      // VDS exports full snapshot and sends to PC without projectId -> PC auto-provisions mirror
      const snapshot = yield* sync.exportSnapshot(vdsRepo, { full: true });
      const imported = yield* vdsPeerClient.postJson({
        environmentId: pc.environmentId,
        path: PeerWorkspaceSyncHttp.PEER_WORKSPACE_SYNC_IMPORT_PATH,
        body: {
          projectTitle: "Demo App",
          repositoryKey: "github.com/acme/demo",
          commit: snapshot.commit,
          ref: snapshot.ref,
          bundle: snapshot.bundle,
        },
        limits: { runtimeMode: "auto", interactionMode: "default" },
        success: PeerWorkspaceSyncImportResult,
      });
      expect(imported.commit).toBe(snapshot.commit);
      expect(imported.needsFullBundle).toBeUndefined();

      // Check out worktree on PC from mirror repo, modify files, and diff back over HTTP
      const mirrorProject = (yield* Ref.get(registeredProjects)).get(imported.projectId)!;
      yield* runGit(mirrorProject.workspaceRoot, [
        "worktree",
        "add",
        "--detach",
        pcWorktree,
        snapshot.commit,
      ]);
      expect(yield* fs.readFileString(path.join(pcWorktree, "draft.txt"))).toBe("from vds\n");
      yield* fs.writeFileString(path.join(pcWorktree, "app.ts"), "export const x = 42;\n");

      const diff = yield* vdsPeerClient.postJson({
        environmentId: pc.environmentId,
        path: PeerWorkspaceSyncHttp.PEER_WORKSPACE_SYNC_DIFF_PATH,
        body: { threadId: remoteThreadId, base: snapshot.commit },
        limits: { runtimeMode: "auto", interactionMode: "default" },
        success: PeerWorkspaceSyncDiffResult,
      });
      expect(diff.files).toEqual(["app.ts"]);

      const applied = yield* sync.applyPatch(vdsRepo, diff.patch);
      expect(applied.applied).toBe(true);
      expect(yield* fs.readFileString(path.join(vdsRepo, "app.ts"))).toBe("export const x = 42;\n");

      // Fenced link cannot diff a thread owned by another link session
      yield* Ref.set(linkSessionRef, "another-link-session");
      const forbidden = yield* vdsPeerClient
        .postJson({
          environmentId: pc.environmentId,
          path: PeerWorkspaceSyncHttp.PEER_WORKSPACE_SYNC_DIFF_PATH,
          body: { threadId: remoteThreadId, base: snapshot.commit },
          limits: { runtimeMode: "auto", interactionMode: "default" },
          success: PeerWorkspaceSyncDiffResult,
        })
        .pipe(Effect.flip);
      expect(forbidden.code).toBe("capability_denied");
    }),
  ).pipe(Effect.provide(Layer.mergeAll(layerGitTools, FetchHttpClient.layer))),
);

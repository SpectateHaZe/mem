import {
  CommandId,
  OrchestratorMcpFailure,
  PeerWorkspaceSyncDiffInput,
  type PeerWorkspaceSyncDiffResult,
  PeerWorkspaceSyncImportInput,
  type PeerWorkspaceSyncImportResult,
  ProjectId,
  linkOriginIsFenced,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceSync from "./WorkspaceSync.ts";

import {
  PEER_WORKSPACE_SYNC_DIFF_PATH,
  PEER_WORKSPACE_SYNC_IMPORT_PATH,
} from "./PeerForwarding.ts";

export { PEER_WORKSPACE_SYNC_DIFF_PATH, PEER_WORKSPACE_SYNC_IMPORT_PATH };

const decodeImportInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PeerWorkspaceSyncImportInput),
);
const decodeDiffInput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PeerWorkspaceSyncDiffInput),
);

const jsonError = (status: number, code: OrchestratorMcpFailure["code"], message: string) =>
  HttpServerResponse.jsonUnsafe(
    { code, message },
    { status, headers: { "cache-control": "no-store" } },
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const authenticator = yield* Effect.serviceOption(McpHttpServer.McpClientAuthenticator);
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const projects = yield* ProjectService.ProjectService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sync = yield* WorkspaceSync.WorkspaceSync;
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;

    const authenticateLinkedPeer = Effect.fn("PeerWorkspaceSyncHttp.authenticate")(function* (
      request: HttpServerRequest.HttpServerRequest,
    ) {
      if (Option.isNone(authenticator)) {
        return jsonError(401, "capability_denied", "Peer authentication is unavailable.");
      }
      const scope = yield* authenticator.value.authenticate(request);
      if (scope === undefined || scope.client?.linked !== true) {
        return jsonError(
          401,
          "capability_denied",
          "A valid linked-environment credential is required.",
        );
      }
      const enabled = yield* serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.linkedEnvironmentsEnabled),
        Effect.orElseSucceed(() => false),
      );
      if (!enabled) {
        return jsonError(
          403,
          "orchestration_error",
          "Linked environments is off on this machine. Turn it on in its Settings → Labs.",
        );
      }
      return scope;
    });

    const handleImport = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* authenticateLinkedPeer(request);
      if (HttpServerResponse.isHttpServerResponse(auth)) return auth;

      const rawText = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
      const parsed = yield* decodeImportInput(rawText).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Invalid workspace sync import request: ${cause.message}`,
            }),
        ),
      );

      let projectId: ProjectId;
      let workspaceRoot: string;

      if (parsed.projectId !== undefined) {
        const existing = yield* projects.getById(parsed.projectId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `Could not read project ${parsed.projectId}: ${cause.message}`,
              }),
          ),
        );
        if (Option.isNone(existing)) {
          return jsonError(404, "invalid_request", `Project ${parsed.projectId} was not found.`);
        }
        projectId = existing.value.id;
        workspaceRoot = existing.value.workspaceRoot;
      } else {
        const keySeed = parsed.repositoryKey ?? parsed.projectTitle ?? parsed.commit;
        const hashBytes = yield* digest
          .digest(Digest.sha256, new TextEncoder().encode(keySeed))
          .pipe(Effect.orDie);
        const slug = Hex.encode(hashBytes).slice(0, 16);
        workspaceRoot = path.join(config.stateDir, "workspace-sync", slug);
        yield* sync.ensureMirrorRepository(workspaceRoot);
        const existingByRoot = yield* projects.getByWorkspaceRoot(workspaceRoot).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `Could not look up synced project: ${cause.message}`,
              }),
          ),
        );
        if (Option.isSome(existingByRoot)) {
          projectId = existingByRoot.value.id;
        } else {
          const mirrorProjectId = ProjectId.make(`project:sync:${slug}`);
          const bootstrapped = yield* projects
            .bootstrap({
              commandId: CommandId.make(`command:workspace-sync:bootstrap:${slug}`),
              projectId: mirrorProjectId,
              title: parsed.projectTitle ?? "Synced workspace",
              workspaceRoot,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `Could not register synced workspace project: ${cause.message}`,
                  }),
              ),
            );
          projectId = bootstrapped.project.id;
        }
      }

      const imported = yield* sync.importSnapshot(workspaceRoot, {
        commit: parsed.commit,
        ref: parsed.ref,
        bundle: parsed.bundle,
      });

      const body: PeerWorkspaceSyncImportResult = {
        projectId,
        commit: parsed.commit,
        ...(imported.needsFullBundle === true ? { needsFullBundle: true } : {}),
      };
      return HttpServerResponse.jsonUnsafe(body, {
        status: 200,
        headers: { "cache-control": "no-store" },
      });
    }).pipe(
      Effect.catchTags({
        OrchestratorMcpFailure: (error) =>
          Effect.succeed(
            jsonError(error.code === "invalid_request" ? 400 : 500, error.code, error.message),
          ),
      }),
    );

    const handleDiff = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* authenticateLinkedPeer(request);
      if (HttpServerResponse.isHttpServerResponse(auth)) return auth;

      const rawText = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
      const parsed = yield* decodeDiffInput(rawText).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Invalid workspace sync diff request: ${cause.message}`,
            }),
        ),
      );

      const { thread } = yield* threads.getThreadRecords(parsed.threadId, []).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: `Thread ${parsed.threadId} was not found.`,
            }),
        ),
      );

      const clientOrigin = {
        sessionId: auth.client!.sessionId,
        label: auth.client!.label,
        access: auth.client!.access,
      };
      if (
        linkOriginIsFenced(clientOrigin) &&
        thread.linkOrigin?.sessionId !== clientOrigin.sessionId
      ) {
        return jsonError(
          403,
          "capability_denied",
          "This linked environment may diff only threads that it started.",
        );
      }

      let cwd = thread.worktreePath;
      if (cwd === null) {
        const project = yield* projects.getById(thread.projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        cwd = project?.workspaceRoot ?? null;
      }
      if (cwd === null) {
        return jsonError(
          400,
          "invalid_request",
          "The remote thread has no workspace directory to diff.",
        );
      }

      const diff = yield* sync.diffSince(cwd, parsed.base);
      const body: PeerWorkspaceSyncDiffResult = {
        patch: diff.patch,
        files: diff.files,
      };
      return HttpServerResponse.jsonUnsafe(body, {
        status: 200,
        headers: { "cache-control": "no-store" },
      });
    }).pipe(
      Effect.catchTags({
        OrchestratorMcpFailure: (error) =>
          Effect.succeed(
            jsonError(
              error.code === "thread_not_found"
                ? 404
                : error.code === "capability_denied"
                  ? 403
                  : error.code === "invalid_request"
                    ? 400
                    : 500,
              error.code,
              error.message,
            ),
          ),
      }),
    );

    return Layer.mergeAll(
      HttpRouter.add("POST", PEER_WORKSPACE_SYNC_IMPORT_PATH, handleImport),
      HttpRouter.add("POST", PEER_WORKSPACE_SYNC_DIFF_PATH, handleDiff),
    );
  }),
);

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  RunId,
  MessageId,
  NodeId,
  RunAttemptId,
  ProviderThreadId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type PluginInvocationContext } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import { pluginTestHost } from "../../../plugins/pluginTestHost.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Handlers from "./handlers.ts";
import { PluginsToolkit } from "./tools.ts";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "plugin-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "plugin-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
function call(
  name: string,
  access: "read-only" | "approval-required" | "full-access",
  options: { foreign?: boolean; thread?: boolean; command?: string } = {},
) {
  const invoked: Array<PluginInvocationContext | undefined> = [];
  const pluginLayer = pluginTestHost([
    {
      apiVersion: 1,
      id: "example",
      name: "Example",
      version: "1.0.0",
      activate: () =>
        Effect.succeed({
          commands: [
            {
              id: "status",
              title: "Status",
              description: "Read status",
              permission: "diagnostics:read",
              agent: true,
              run: (_input, context) =>
                Effect.sync(() => {
                  invoked.push(context);
                  return { ready: true };
                }),
            },
            {
              id: "configure",
              title: "Configure",
              description: "Private settings",
              permission: "providers:manage",
              agent: true,
              run: (_input, context) =>
                Effect.sync(() => {
                  invoked.push(context);
                  return { ready: true };
                }),
            },
            {
              id: "private",
              title: "Private",
              description: "Client only",
              permission: "providers:manage",
              agent: false,
              run: () => Effect.succeed(null),
            },
          ],
        }),
    },
  ]);
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "plugin-mcp-tool" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { runEffectWorker: false },
  );
  return Effect.gen(function* () {
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    if (options.thread) {
      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:trusted"),
        threadId: ThreadId.make("trusted-thread"),
        projectId: ProjectId.make("trusted-project"),
        title: "Trusted",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    if (options.thread) {
      const at = yield* DateTime.now;
      yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
        id: EventId.make("trusted:run"),
        type: "run.created",
        threadId: ThreadId.make("trusted-thread"),
        occurredAt: at,
        payload: {
          id: RunId.make("trusted:run"),
          threadId: ThreadId.make("trusted-thread"),
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
          providerThreadId: ProviderThreadId.make("trusted:provider"),
          userMessageId: MessageId.make("trusted:message"),
          rootNodeId: NodeId.make("trusted:node"),
          activeAttemptId: RunAttemptId.make("trusted:attempt"),
          status: "running",
          requestedAt: at,
          startedAt: at,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name,
        arguments:
          name === "t3_plugins_list"
            ? {}
            : {
                pluginId: "example",
                commandId: options.command ?? "status",
                input: { projectId: "forged-project", threadId: "forged-thread" },
                permission: "diagnostics:read",
              },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: options.foreign ? EnvironmentId.make("other-environment") : environmentId,
          requestNamespace: "client:plugin-test",
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
          thread: options.thread
            ? {
                threadId: ThreadId.make("trusted-thread"),
                providerSessionId: "session",
                providerInstanceId: ProviderInstanceId.make("codex"),
              }
            : undefined,
          client: { sessionId: "session", label: "Plugin test", access },
        }),
      );
    const output = yield* decode(
      result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    );
    return { output, invoked, environmentId };
  }).pipe(
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(
      McpHttpServer.toolkitRegistration(PluginsToolkit, Handlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(runtime),
        Layer.provideMerge(pluginLayer),
      ),
    ),
    Effect.scoped,
  );
}

it.effect("lists only explicitly agent-enabled commands", () =>
  Effect.gen(function* () {
    const { output } = yield* call("t3_plugins_list", "read-only");
    expect(output).toMatchObject({
      plugins: [
        {
          commands: [
            expect.objectContaining({ id: "status" }),
            expect.objectContaining({ id: "configure" }),
          ],
        },
      ],
    });
  }),
);
it.effect("read tools refuse a write command even when the caller forges its permission", () =>
  Effect.gen(function* () {
    const { output, invoked } = yield* call("t3_plugin_read", "full-access", {
      command: "configure",
    });
    expect(output).not.toEqual({ ready: true });
    expect(invoked).toEqual([]);
    expect((yield* call("t3_plugin_read", "read-only")).output).toEqual({ ready: true });
  }),
);
it.effect.each(["read-only", "approval-required"] as const)(
  "denies environment writes from a %s client before invoking a plugin",
  (access) =>
    Effect.gen(function* () {
      const { output, invoked } = yield* call("t3_plugin_run", access);
      expect(output).toMatchObject({ code: "capability_denied" });
      expect(invoked).toEqual([]);
    }),
);
it.effect("allows writes from a full-access caller", () =>
  Effect.gen(function* () {
    const { output, invoked } = yield* call("t3_plugin_run", "full-access", {
      command: "configure",
    });
    expect(output).toEqual({ ready: true });
    expect(invoked).toHaveLength(1);
  }),
);
it.effect("denies credentials belonging to a different environment", () =>
  Effect.gen(function* () {
    const { output, invoked } = yield* call("t3_plugin_run", "full-access", { foreign: true });
    expect(output).toMatchObject({ code: "capability_denied" });
    expect(invoked).toEqual([]);
  }),
);
it.effect("binds plugin commands to the credential thread instead of agent input", () =>
  Effect.gen(function* () {
    const { output, invoked, environmentId } = yield* call("t3_plugin_run", "full-access", {
      thread: true,
    });
    expect(output).toEqual({ ready: true });
    expect(invoked[0]).toEqual({
      audience: "agent",
      environmentId,
      projectId: "trusted-project",
      threadId: "trusted-thread",
    });
  }),
);

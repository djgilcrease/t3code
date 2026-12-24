import { expect, it } from "@effect/vitest";
import * as PluginThreads from "./PluginThreads.ts";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";

it.effect("reports unavailable repository identity through the plugin error boundary", () =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const projectId = ProjectId.make("plugin-repository-project");
    const threadId = ThreadId.make("plugin-repository-thread");
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "plugin-repository-" });
    yield* (yield* ProjectService.ProjectService).create({
      commandId: CommandId.make("plugin-repository-project:create"),
      projectId,
      title: "Repository unavailable",
      workspaceRoot: directory,
    });
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("plugin-repository-thread:create"),
      threadId,
      projectId,
      title: "Repository unavailable",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const plugins = yield* PluginThreads.PluginThreads;
    const error = yield* plugins.describe(threadId).pipe(Effect.flip);
    expect(error._tag).toBe("PluginThreadError");
    expect(error.message).toBe("This thread's repository could not be identified.");
  }).pipe(
    Effect.provide(
      PluginThreads.layer.pipe(
        Layer.provideMerge(
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: (cwd) =>
              Effect.fail(
                new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({ cwd }),
              ),
          }),
        ),
        Layer.provideMerge(
          McpToolkitSupport.makeMcpTestBaseLayer({ name: "plugin-repository-unavailable" }),
        ),
      ),
    ),
  ),
);

it("keeps the first message and the newest ones when a conversation is too long to copy", () => {
  const messages = Array.from({ length: 2_500 }, (_, index) => ({
    role: "user" as const,
    text: `message ${index}`,
    createdAt: "1970-01-01T00:00:00.000Z",
  }));
  const bounded = PluginThreads.boundPortableMessages(messages);
  expect(bounded.omitted).toBe(500);
  expect(bounded.messages).toHaveLength(2_000);
  expect(bounded.messages[0]?.text).toBe("message 0");
  expect(bounded.messages.at(-1)?.text).toBe("message 2499");
});

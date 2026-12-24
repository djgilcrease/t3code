import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { GitCommandError } from "@t3tools/contracts/git";
import { ThreadId, EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as WorktreeRemoval from "./WorktreeRemovalService.ts";

it.effect.each([
  {
    owners: [
      { id: "live", deleted: false },
      { id: "deleted", deleted: true },
    ],
    expected: ["live"],
  },
  {
    owners: [
      { id: "older", deleted: true },
      { id: "latest", deleted: true },
    ],
    expected: ["latest"],
  },
  {
    owners: [
      { id: "one", deleted: false },
      { id: "two", deleted: false },
    ],
    expected: ["one", "two"],
  },
])(
  "posts failed removal to its owners without reviving unrelated deleted threads: $expected",
  ({ owners, expected }) => {
    const failure = new GitCommandError({
      operation: "worktree.removing",
      command: "plugin-lifecycle",
      cwd: "/repo",
      detail: "Stop containers: exit 7.",
    });
    const now = DateTime.makeUnsafe(0);
    const threads: OrchestrationV2AppThread[] = owners.map((owner, index) => {
      const id = ThreadId.make(owner.id);
      return {
        id,
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make("project:cleanup-owner"),
        title: owner.id,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature",
        worktreePath: "/worktrees/feature",
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        forkedFrom: null,
        createdAt: now,
        updatedAt: DateTime.makeUnsafe(index),
        archivedAt: null,
        settledOverride: "settled",
        settledAt: now,
        lastVisitedAt: null,
        deletedAt: owner.deleted ? now : null,
      };
    });
    const database = SqlitePersistence.layerMemory;
    const layer = ProviderReplayHarness.layerWithRegistry(
      { name: "plugin-cleanup-notices" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: database, runEffectWorker: false },
    );
    return Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      for (const thread of threads)
        yield* store.apply({
          id: EventId.make(`create:${thread.id}`),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        });
      const reportFailure = yield* WorktreeRemoval.makeFailureReporter();
      yield* reportFailure({ cwd: "/repo", path: "/worktrees/feature", message: failure.detail });
      for (const thread of threads) {
        const projection = yield* store.getThreadProjection(thread.id);
        expect(projection.thread.settledOverride).toBe(
          expected.includes(thread.id) ? "active" : "settled",
        );
        const history = yield* store.getTimelinePage(thread.id, { limit: 20, view: "activity" });
        const notices = history.items.filter(
          ({ item }) => item.type === "notification" && item.outcome === "failed",
        );
        expect(notices).toHaveLength(expected.includes(thread.id) ? 1 : 0);
        if (notices.length)
          expect(notices[0]?.item).toMatchObject({
            detail: expect.stringContaining("Stop containers: exit 7."),
          });
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layer,
          ProjectionStore.layer.pipe(Layer.provide(Layer.merge(database, NodeCrypto.layerDigest))),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    );
  },
);

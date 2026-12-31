import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

import notificationJournal from "./Migrations/193_NotificationJournal.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration'), (81, 'NotificationJournal')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    81, 82, 86, 90, 92, 96, 97, 99, 101, 103, 108, 111, 112, 120, 121, 122, 126, 127, 128, 134, 135,
    136, 137, 146, 150, 161, 162, 169, 173, 183, 185, 189, 191, 192,
  ])("upgrades the published notification journal at id %s without losing events", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: id - 1 });
      yield* notificationJournal;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, 'NotificationJournal')`;
      yield* sql`INSERT INTO notification_journal (event_id, payload_json) VALUES ('retained', '{}')`;

      if (id === 134) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
          ) VALUES (
            'retained-link', 'thread:links', 'user', 0, '2026-12-09', '2026-12-09',
            ${JSON.stringify({ text: String.raw`See [v1\.2 \#3](https://release.dev/n)` })}, NULL
          )
        `;
      }
      if (id === 120) {
        yield* sql`INSERT INTO peer_environment_links (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, last_error)
            VALUES ('retained-peer', 'peer-secret', 'Box', '[]', 'auto', '2026-11-01', '2026-12-01', 'Box did not answer.')`;
      }
      if (id === 137) {
        const indexes = yield* sql<{
          readonly sql: string;
        }>`SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_effect_outbox_claim_idx'`;
        assert.include(indexes[0]?.sql, "lease_expires_at");
      }
      const displacedIndex =
        id === 146
          ? "orchestration_v2_effect_outbox_prune_settled_idx"
          : id === 150
            ? "orchestration_v2_projection_threads_active_group_idx"
            : id === 161
              ? "orchestration_v2_projection_run_attempts_root_latest_idx"
              : id === 162
                ? "orchestration_command_receipts_legacy_thread_idx"
                : id === 169
                  ? "orchestration_v2_projection_run_attempts_live_idx"
                  : id === 173
                    ? "orchestration_v2_projection_subagents_remote_result_idx"
                    : id === 183
                      ? "orchestration_v2_effect_outbox_claim_live_idx"
                      : id === 191
                        ? "orchestration_v2_projection_subagents_id_thread_idx"
                        : null;
      if (displacedIndex !== null) {
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ${displacedIndex}`,
          [],
        );
      }
      if (id === 185) {
        assert.strictEqual(
          (yield* sql`SELECT name FROM sqlite_master WHERE name = 'idx_orch_events_stream_sequence'`)
            .length,
          1,
        );
      }
      if (id === 189) {
        const indexes = yield* sql<{
          readonly sql: string;
        }>`SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_provider_threads_session_idx'`;
        assert.notInclude(indexes[0]?.sql, "provider_session_id, provider_thread_id");
      }
      if (id === 192) {
        const indexes = yield* sql<{
          readonly sql: string;
        }>`SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_runs_thread_instance_idx'`;
        assert.notInclude(indexes[0]?.sql, "completed_at");
      }
      const before = yield* history;
      yield* sql`PRAGMA query_only = ON`;
      yield* checkMigrations();
      assert.deepStrictEqual(yield* history, before);
      yield* sql`PRAGMA query_only = OFF`;
      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([migrationId]) => migrationId >= id),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
      if (id === 192) {
        const indexes = yield* sql<{
          readonly sql: string;
        }>`SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_runs_thread_instance_idx'`;
        assert.include(
          indexes[0]?.sql,
          "(completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC",
        );
      }

      if (id === 189) {
        const indexes = yield* sql<{
          readonly sql: string;
        }>`SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_provider_threads_session_idx'`;
        assert.include(indexes[0]?.sql, "provider_session_id, provider_thread_id");
      }
      if (id === 185) {
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master WHERE name = 'idx_orch_events_stream_sequence'`,
          [],
        );
        const indexes = yield* sql<{
          readonly sql: string;
        }>`SELECT sql FROM sqlite_master WHERE name = 'idx_orch_events_command_id'`;
        assert.include(indexes[0]?.sql, "WHERE command_id IS NOT NULL");
      }
      if (displacedIndex !== null) {
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ${displacedIndex}`,
          [{ name: displacedIndex }],
        );
      }
      if (id === 137) {
        const indexes = yield* sql<{
          readonly sql: string;
        }>`SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_effect_outbox_claim_idx'`;
        assert.include(indexes[0]?.sql, "status, available_at, created_at, effect_id");
      }
      if (id === 135) {
        const gateColumns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(scheduled_tasks)`;
        assert.include(
          gateColumns.map((column) => column.name),
          "gate_script",
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
      }
      if (id === 134) {
        assert.deepStrictEqual(
          yield* sql`SELECT search_text FROM orchestration_v2_projection_messages WHERE message_id = 'retained-link'`,
          [{ search_text: "See v1.2 #3" }],
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
      }

      const columns = yield* sql<{
        readonly name: string;
      }>`PRAGMA table_info(orchestration_v2_projection_messages)`;
      assert.include(
        columns.map((column) => column.name),
        "search_text",
      );
      const indexes = yield* sql<{
        readonly name: string;
      }>`SELECT name FROM sqlite_master WHERE type = 'index'`;
      for (const name of [
        "orchestration_v2_projection_nodes_parent_idx",
        "orchestration_v2_projection_nodes_provider_turn_idx",
        "orchestration_v2_projection_turn_items_provider_turn_idx",
      ])
        assert.notInclude(
          indexes.map((index) => index.name),
          name,
        );
      for (const name of [
        "orchestration_v2_projection_turn_items_usage_limit_idx",
        "orchestration_v2_projection_messages_deferred_command_idx",
        "orchestration_v2_projection_subagents_routable_idx",
        "orchestration_v2_projection_context_transfers_fork_idx",
        "orchestration_v2_projection_runs_delegated_task_idx",
        "orchestration_v2_projection_messages_delegated_task_idx",
        "orchestration_v2_projection_runs_hidden_items_idx",
        "agent_feedback_run_idx",
        "orchestration_v2_projection_run_attempts_superseded_idx",
        "orchestration_v2_projection_runs_scheduled_prompt_idx",
        "orchestration_v2_projection_runs_restart_continuation_idx",
      ])
        assert.include(
          indexes.map((index) => index.name),
          name,
        );
      const countColumns = yield* sql<{
        readonly name: string;
      }>`PRAGMA table_info(orchestration_v2_projection_thread_item_counts)`;
      assert.deepStrictEqual(
        countColumns.map((column) => column.name),
        ["thread_id", "item_count"],
      );
      assert.isTrue(
        (yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'layout_command_approvals'`)
          .length === 1,
      );
      const feedbackColumns = yield* sql<{
        readonly name: string;
      }>`PRAGMA table_info(agent_feedback)`;
      assert.include(
        feedbackColumns.map((column) => column.name),
        "error_code",
      );
      if (id === 120) {
        const peer =
          yield* sql`SELECT last_error FROM peer_environment_links WHERE environment_id = 'retained-peer'`;
        assert.deepStrictEqual(peer, [{ last_error: null }]);
      }
      assert.isTrue(
        (yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_opened_run_receipts'`)
          .length === 1,
      );
      const scheduledColumns = yield* sql<{
        readonly name: string;
      }>`PRAGMA table_info(scheduled_tasks)`;
      assert.include(
        scheduledColumns.map((column) => column.name),
        "pending_outcome_thread_id",
      );
      assert.include(
        scheduledColumns.map((column) => column.name),
        "pending_outcome_message_id",
      );
      const events = yield* sql`SELECT event_id, payload_json FROM notification_journal`;
      assert.deepStrictEqual(events, [{ event_id: "retained", payload_json: "{}" }]);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
      assert.equal(CliError.getUserMessage(failure), failure.message);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the authored and resuming message indexes past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 183 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
      `;

      yield* runMigrations({ toMigrationInclusive: 186 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.includeMembers(
        indexes.map((index) => index.name),
        [
          "orchestration_v2_projection_messages_latest_authored_idx",
          "orchestration_v2_projection_messages_resuming_idx",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refreshes the search text of settled messages with multiline or quoted code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 187 });
      const code = "Find `before\nold\\_東京\nafter`.";
      const stale = "Find `before\nold_東京\nafter`.";
      const quote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        text: "東京",
        start: 0,
        end: 2,
        prefix: "",
        suffix: "",
      });
      const insert = (
        id: string,
        streaming: number,
        text: string,
        searchText: string | null,
      ) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${id}, 'thread', 'user', ${streaming}, '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insert("code", 0, code, stale);
      yield* insert("quote", 0, `See \`${quote}\`.`, null);
      yield* insert("streaming", 1, code, stale);

      yield* runMigrations({ toMigrationInclusive: 188 });

      const rows = yield* sql`
        SELECT message_id, search_text, cjk_bigrams
        FROM orchestration_v2_projection_messages ORDER BY message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "code", search_text: null, cjk_bigrams: "東京" },
        { message_id: "quote", search_text: "See `東京`.", cjk_bigrams: "東京" },
        { message_id: "streaming", search_text: stale, cjk_bigrams: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

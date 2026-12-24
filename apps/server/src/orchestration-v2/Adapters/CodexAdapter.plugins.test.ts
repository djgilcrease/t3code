import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { pluginTestHost } from "../../plugins/pluginTestHost.ts";
import { assert, describe, it } from "@effect/vitest";
import { CodexSettings } from "@t3tools/contracts/settings";
import { ThreadId, ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import { PluginError } from "@t3tools/contracts/plugins";
import { Platform as HostProcessPlatform } from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as CodexAdapter from "./CodexAdapterSupport.ts";
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
describe("Codex plugin launch integration", () => {
  it.effect(
    "applies plugin routing at spawn and refuses to spawn when the routing hook fails",
    () =>
      Effect.gen(function* () {
        const spawned: Array<{ args: ChildProcess.StandardCommand["args"]; env: unknown }> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command))
            spawned.push({ args: command.args, env: command.options.env });
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
            }),
          );
        });
        let routingAvailable = true;
        const factory = yield* CodexAdapter.CodexAppServerClientFactory.pipe(
          Effect.provide(
            CodexAdapter.layerAppServerClientFactory.pipe(Layer.provide(PortScanner.layerTest)),
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
          Effect.provide(
            pluginTestHost([
              {
                apiVersion: 1,
                id: "routing",
                name: "Routing",
                version: "1.0.0",
                activate: () =>
                  Effect.succeed({
                    prepareLaunch: (launch) =>
                      routingAvailable
                        ? Effect.succeed({
                            ...launch,
                            args: [...launch.args, "--plugin-route"],
                            environment: {
                              ...launch.environment,
                              PLUGIN_ROUTE: "private",
                              DELETE_ME: undefined,
                            },
                          })
                        : Effect.fail(
                            new PluginError({
                              operation: "launch-plugin-unavailable",
                              cause: null,
                            }),
                          ),
                  }),
              },
            ]),
          ),
        );
        const open = factory
          .open({
            instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
            threadId: ThreadId.make("thread-plugin-routing"),
            providerSessionId: ProviderSessionId.make("session-plugin-routing"),
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/workspace",
            }),
            settings: DEFAULT_CODEX_SETTINGS,
            environment: { ORIGINAL: "kept", DELETE_ME: "remove" },
          })
          .pipe(Effect.scoped, Effect.exit);
        yield* open;
        assert.lengthOf(spawned, 1);
        assert.include(spawned[0]?.args ?? [], "--plugin-route");
        assert.deepEqual(spawned[0]?.env, {
          ORIGINAL: "kept",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "T3 Code",
          DELETE_ME: undefined,
          PLUGIN_ROUTE: "private",
        });
        routingAvailable = false;
        yield* open;
        assert.lengthOf(spawned, 1);
      }).pipe(
        Effect.provideService(HostProcessPlatform, "linux"),
        Effect.provide(NodeFileSystem.layer),
      ),
  );
});

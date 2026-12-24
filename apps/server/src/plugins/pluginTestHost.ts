import * as PluginManager from "./PluginManager.ts";
import * as PluginPackages from "./PluginPackages.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type T3Plugin } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const encodeConfig = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as PluginModuleLoader from "./PluginModuleLoader.ts";
import * as PluginRegistry from "./PluginRegistry.ts";

export const pluginTestHost = (plugins: readonly T3Plugin[]) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-host-" });
      yield* fs.writeFileString(
        `${home}/plugins.json`,
        encodeConfig({
          plugins: plugins.map((plugin, index) => ({
            id: plugin.id,
            path: `/plugins/${index}.mjs`,
            enabled: true,
          })),
        }),
      );
      return Layer.merge(PluginRegistry.layer, ServerEnvironment.layer).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.succeed(PluginModuleLoader.PluginModuleLoader, {
            load: Effect.fn("PluginTestHost.load")((path) =>
              Effect.succeed({ default: plugins[Number(path.split("/").at(-1)?.split(".")[0])] }),
            ),
          }),
        ),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerConfig.layerTest(home, home)),
      );
    }),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

export const layerPluginRuntime = PluginManager.layer.pipe(
  Layer.provide(PluginPackages.layer),
  Layer.provideMerge(PluginRegistry.layer.pipe(Layer.provide(PluginModuleLoader.layer))),
  Layer.provideMerge(ServerSecretStore.layer),
);

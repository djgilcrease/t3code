import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type PluginCatalog,
  type PluginTone,
  type PluginView,
  type PluginCommandInput,
} from "@t3tools/contracts/plugins";
import * as Option from "effect/Option";
import type * as AtomType from "effect/reactivity/Atom";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { pluginThreadDetailsViews } from "../plugins.ts";

export interface PluginEnvironmentStatus {
  readonly key: string;
  readonly tone: PluginTone;
  readonly label: string;
  readonly detail: string | null;
}
type StatusByEnvironment = ReadonlyMap<EnvironmentId, readonly PluginEnvironmentStatus[]>;

export function createPluginSummaryAtoms(input: {
  readonly connectedEnvironmentIdsAtom: AtomType.Atom<ReadonlyArray<EnvironmentId>>;
  readonly pluginCatalog: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => AtomType.Atom<AsyncResult.AsyncResult<PluginCatalog, unknown>>;
  readonly pluginView: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly pluginId: string; readonly viewId: string };
  }) => AtomType.Atom<AsyncResult.AsyncResult<PluginView, unknown>>;
}) {
  /** One row per connected environment; a catalog that is still loading is null. */
  const pluginCatalogsAtom = Atom.make((get) =>
    get(input.connectedEnvironmentIdsAtom).map((environmentId) => ({
      environmentId,
      catalog: AsyncResult.getOrElse(
        get(input.pluginCatalog({ environmentId, input: {} })),
        () => null,
      ),
    })),
  );
  /**
   * Toned status items per environment, for thread rows. Read once per environment and kept
   * identical while nothing changed, so memoized rows do not re-render on a plugin refresh.
   */
  const pluginStatusByEnvironmentAtom = Atom.make((get): StatusByEnvironment => {
    const next = new Map<EnvironmentId, readonly PluginEnvironmentStatus[]>();
    for (const { environmentId, catalog } of get(pluginCatalogsAtom)) {
      if (catalog === null) continue;
      for (const { plugin, viewId } of pluginThreadDetailsViews(catalog)) {
        const view = AsyncResult.getOrElse(
          get(input.pluginView({ environmentId, input: { pluginId: plugin.id, viewId } })),
          () => null,
        );
        for (const block of view?.blocks ?? []) {
          if (block.kind !== "status" || block.tone === undefined || block.label === undefined)
            continue;
          const target = block.environmentId
            ? EnvironmentId.make(block.environmentId)
            : environmentId;
          const status = {
            key: `${environmentId}:${plugin.id}:${viewId}:${block.id}`,
            tone: block.tone,
            label: block.label,
            detail: block.detail ?? null,
          };
          next.set(target, [...(next.get(target) ?? []), status]);
        }
      }
    }
    const previous = Option.getOrNull(get.self<StatusByEnvironment>());
    return previous !== null && JSON.stringify([...previous]) === JSON.stringify([...next])
      ? previous
      : next;
  });
  const managedPluginEnvironmentsAtom = Atom.make((get) =>
    get(pluginCatalogsAtom).flatMap(({ environmentId, catalog }) =>
      catalog === null
        ? []
        : catalog.plugins.flatMap((plugin) =>
            plugin.status !== "active"
              ? []
              : plugin.views
                  .filter((view) => view.location === "managed-environments")
                  .flatMap((view) => {
                    const content = AsyncResult.getOrElse(
                      get(
                        input.pluginView({
                          environmentId,
                          input: { pluginId: plugin.id, viewId: view.id },
                        }),
                      ),
                      () => null,
                    );
                    return (content?.blocks ?? []).flatMap((block) => {
                      if (block.kind !== "environment") return [];
                      const command = plugin.commands.find(
                        (command) => command.id === block.connect.command,
                      );
                      if (!command) return [];
                      return [
                        {
                          ...block,
                          owner: { environmentId, pluginId: plugin.id },
                          command: {
                            pluginId: plugin.id,
                            commandId: command.id,
                            permission: command.permission,
                            input: block.connect.input,
                          } satisfies PluginCommandInput,
                        },
                      ];
                    });
                  }),
          ),
    ),
  );
  return { pluginCatalogsAtom, pluginStatusByEnvironmentAtom, managedPluginEnvironmentsAtom };
}

export { createManagedPluginConnections } from "../plugins/managed.ts";

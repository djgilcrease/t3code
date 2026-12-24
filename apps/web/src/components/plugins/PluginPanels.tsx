import { T, useGT } from "gt-react";
import { Switch } from "../ui/switch";
import { PluginAssociationsView } from "./PluginAssociationsView";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { clientNoticeRoutingConflicted } from "@t3tools/client-runtime/notificationRouting";
import { pluginCatalogsAtom } from "../../state/plugins";
import { PluginManagement } from "./PluginManagement";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type PluginAction,
  type PluginCatalog,
  type PluginCommandDescriptor,
  type PluginCommandInput,
  type PluginInput,
  type PluginViewDescriptor,
} from "@t3tools/contracts/plugins";
import {
  pluginFormDefaults,
  pluginFormInput,
  pluginLink,
  pluginSecretResult,
  pluginNoticeResult,
  pluginViewResult,
  pluginGraphLayout,
  type PluginForm,
} from "@t3tools/client-runtime/plugins";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";
import { useContext, useEffect, useRef, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { Input } from "../ui/input";

function associationQuery(selection: PluginInput) {
  const search = selection.associationSearch;
  return search &&
    typeof search === "object" &&
    !Array.isArray(search) &&
    "query" in search &&
    typeof search.query === "string"
    ? search.query
    : "";
}

type Entry = PluginCatalog["plugins"][number];
type Location = PluginViewDescriptor["location"];

/** Mounted only on feature surfaces; plugins add no transcript render work. */
export function PluginPanels({
  environmentId,
  location,
  pluginId,
  viewId,
  context,
  onCommandResult,
}: {
  environmentId: EnvironmentId;
  onCommandResult?: (result: unknown) => void;
  context?: PluginInput;
  pluginId?: string;
  viewId?: string;
  location: Location;
}) {
  const routingConflict = clientNoticeRoutingConflicted(useAtomValue(pluginCatalogsAtom));
  const query = serverEnvironment.pluginCatalog({ environmentId, input: {} });
  const result = useAtomValue(query);
  const catalog = Option.getOrNull(AsyncResult.value(result));
  if (!catalog)
    return result._tag === "Failure" ? (
      <p role="status">
        <T>Plugins could not be loaded.</T>
      </p>
    ) : null;
  const available = catalog.plugins.some(
    (plugin) =>
      plugin.status === "active" &&
      plugin.id === pluginId &&
      plugin.views.some((view) => view.id === viewId && view.location === location),
  );
  if ((location === "settings-page" || location === "environment-launcher") && !available)
    return (
      <p role="status">
        <T>
          This extension page is unavailable. Enable or reinstall its plugin in Plugins settings.
        </T>
      </p>
    );
  return (
    <div className="space-y-4">
      {location === "settings-page" && routingConflict && (
        <p role="status">
          <T>
            Multiple extensions or environments claim client notices. Keep notice routing enabled in
            one place; builtin presentation remains in control.
          </T>
        </p>
      )}
      {catalog.configurationError && (
        <p role="status">
          <T>Plugin configuration could not be loaded. Check plugins.json on this environment.</T>
        </p>
      )}
      {location === "settings" && (
        <PluginManagement environmentId={environmentId} catalog={catalog} />
      )}
      {catalog.plugins.flatMap((plugin) =>
        plugin.views
          .filter(
            (v) =>
              plugin.status === "active" &&
              v.location === location &&
              (!pluginId || plugin.id === pluginId) &&
              (!viewId || v.id === viewId),
          )
          .map((view) => (
            <PluginPanel
              key={`${plugin.id}:${view.id}:${JSON.stringify(context ?? {})}`}
              environmentId={environmentId}
              plugin={plugin}
              view={view}
              {...(context ? { context } : {})}
              {...(onCommandResult ? { onCommandResult } : {})}
            />
          )),
      )}
    </div>
  );
}

function PluginPanel({
  environmentId,
  plugin,
  view,
  context,
  onCommandResult,
}: {
  environmentId: EnvironmentId;
  plugin: Entry;
  view: PluginViewDescriptor;
  onCommandResult?: (result: unknown) => void;
  context?: PluginInput;
}) {
  const gt = useGT();
  const [selection, setSelection] = useState<PluginInput>({});
  const query = serverEnvironment.pluginView({
    environmentId,
    input: { pluginId: plugin.id, viewId: view.id, context: { ...context, ...selection } },
  });
  const result = useAtomValue(query);
  const [page, setPage] = useState<ReturnType<typeof pluginViewResult>>(null);
  const content = page?.view ?? Option.getOrNull(AsyncResult.value(result));
  const registry = useContext(RegistryContext);
  const execute = useAtomCommand(serverEnvironment.executePluginCommand);
  const commandAccess = Atom.make(
    (get) =>
      new Set(
        plugin.commands
          .filter((command) =>
            get(
              serverEnvironment.executePluginCommand.permissionAtom(environmentId, {
                pluginId: plugin.id,
                commandId: command.id,
                permission: command.permission,
                input: {},
              }),
            ),
          )
          .map((command) => command.id),
      ),
  );
  const allowedCommands = useAtomValue(commandAccess);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  const [secret, setSecret] = useState<ReturnType<typeof pluginSecretResult>>(null);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<ReturnType<typeof pluginNoticeResult>>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Secret expiry owns a timer cancelled on replacement or unmount.
  useEffect(() => {
    if (!secret) return;
    const timer = setTimeout(() => setSecret(null), 30_000);
    return () => clearTimeout(timer);
  }, [secret]);
  const run = async (action: PluginAction) => {
    const command = plugin.commands.find((command) => command.id === action.command);
    if (!command || running.current) return false;
    running.current = true;
    setSecret(null);
    setCopied(false);
    setBusy(true);
    setError(null);
    setNotice(null);
    return execute({
      environmentId,
      input: {
        pluginId: plugin.id,
        commandId: command.id,
        permission: command.permission,
        input: action.input,
      },
    })
      .then((outcome) => {
        if (outcome._tag === "Success") {
          setSecret(pluginSecretResult(outcome.value));
          setNotice(pluginNoticeResult(outcome.value));
          const nextPage = pluginViewResult(outcome.value);
          if (nextPage) setPage(nextPage);
          onCommandResult?.(outcome.value);
        }
        if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
          const failure = squashAtomCommandFailure(outcome);
          setError(
            failure instanceof Error ? failure.message : gt`The plugin command failed. Try again.`,
          );
        }
        registry.refresh(query);
        return (
          outcome._tag === "Success" &&
          !["danger", "warning"].includes(pluginNoticeResult(outcome.value)?.tone ?? "success")
        );
      })
      .finally(() => {
        running.current = false;
        setBusy(false);
      });
  };
  if (content?.blocks.length === 0 && !page) return null;
  return (
    <section
      className={
        view.location === "project-new-thread"
          ? "space-y-3 px-4 py-3"
          : "space-y-3 rounded-lg border p-4"
      }
      aria-label={view.title}
    >
      <div
        className={
          view.location === "project-new-thread"
            ? "hidden"
            : "flex items-center justify-between gap-3"
        }
      >
        <h3 className="text-sm font-medium">{content?.title ?? view.title}</h3>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setPage(null);
            registry.refresh(query);
          }}
        >
          {page ? gt`Back` : gt`Refresh`}
        </Button>
      </div>
      {notice && <p role={notice.tone === "danger" ? "alert" : "status"}>{notice.text}</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {secret && (
        <div className="space-y-2 rounded-md border p-3" role="region" aria-label={secret.label}>
          <label className="block space-y-1 text-sm">
            <span>{secret.label}</span>
            <Input type="password" readOnly value={secret.value} autoComplete="off" />
          </label>
          <p className="text-xs text-muted-foreground">
            <T>Hidden again after 30 seconds. Copy only to a destination you trust.</T>
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void navigator.clipboard
                  .writeText(secret.value)
                  .then(() => setCopied(true))
                  .catch(() => setCopied(false))
              }
            >
              {copied ? gt`Copied` : gt`Copy key`}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSecret(null)}>
              <T>Dismiss key</T>
            </Button>
          </div>
        </div>
      )}
      {result._tag === "Failure" && (
        <p role="alert">
          <T>This plugin view could not be loaded.</T>
        </p>
      )}
      {content?.blocks.map((block) => {
        if (block.kind === "toggle")
          return (
            <label key={block.id} className="flex items-center justify-between gap-3">
              {block.label}
              <Switch
                aria-label={block.label}
                checked={block.value}
                disabled={busy || !allowedCommands.has(block.action.command)}
                onCheckedChange={() => void run(block.action)}
              />
            </label>
          );
        if (block.kind === "associations")
          return (
            <PluginAssociationsView
              key={block.id}
              block={block}
              busy={busy}
              run={run}
              submittedQuery={associationQuery(selection)}
              canRun={(action) => allowedCommands.has(action.command)}
              search={(query, cursor) =>
                setSelection((current) => ({
                  ...current,
                  associationSearch: { blockId: block.id, query, ...(cursor ? { cursor } : {}) },
                }))
              }
            />
          );

        if (block.kind === "graph")
          return (
            <PluginGraph
              key={block.id}
              block={block}
              environmentId={environmentId}
              plugin={plugin}
              busy={busy}
              run={run}
            />
          );
        if (block.kind === "collection")
          return (
            <PluginCollection
              key={block.id}
              block={block}
              select={(input) => setSelection((current) => ({ ...current, ...input }))}
            />
          );
        if (block.kind === "image")
          return (
            <img
              key={block.id}
              src={block.source}
              alt={block.label}
              className="max-h-96 max-w-full object-contain"
            />
          );
        if (block.kind === "code")
          return (
            <pre
              key={block.id}
              className="max-h-96 overflow-auto whitespace-pre text-xs"
              tabIndex={0}
            >
              <code>{block.text}</code>
            </pre>
          );
        if (block.kind === "text")
          return (
            <p key={block.id} className="whitespace-pre-wrap wrap-break-word text-sm">
              {block.text}
            </p>
          );
        if (block.kind === "link") {
          const href = pluginLink(block.url);
          return href ? (
            <a
              key={block.id}
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-sm underline"
            >
              {block.label}
            </a>
          ) : null;
        }
        if (block.kind === "actions")
          return (
            <div key={block.id} className="flex flex-wrap gap-2">
              {block.actions.map((action) => (
                <PluginActionButton
                  key={action.id}
                  action={action}
                  environmentId={environmentId}
                  plugin={plugin}
                  busy={busy}
                  run={run}
                />
              ))}
            </div>
          );
        if (block.kind === "form")
          return (
            <PluginFormView
              key={block.instance ?? JSON.stringify(block)}
              form={block}
              environmentId={environmentId}
              plugin={plugin}
              busy={busy}
              run={run}
            />
          );
        if (block.kind === "status" || block.kind === "environment") return null;
        return (
          <div key={block.id} className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr>
                  {block.columns.map((column) => (
                    <th key={column} className="p-2">
                      {column}
                    </th>
                  ))}
                  <th>
                    <span className="sr-only">
                      <T>Actions</T>
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row) => (
                  <tr key={row.id}>
                    {row.cells.map((cell, k) => (
                      <td key={block.columns[k]} className="p-2">
                        {cell}
                      </td>
                    ))}
                    <td>
                      <div className="flex gap-2">
                        {row.actions.map((action) => (
                          <PluginActionButton
                            key={action.id}
                            action={action}
                            environmentId={environmentId}
                            plugin={plugin}
                            busy={busy}
                            run={run}
                          />
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </section>
  );
}

function commandInput(
  plugin: Entry,
  command: PluginCommandDescriptor | undefined,
  action: PluginAction,
): PluginCommandInput {
  return {
    pluginId: plugin.id,
    commandId: action.command,
    permission: command?.permission ?? "environment:maintain",
    input: action.input,
  };
}
function PluginActionButton({
  action,
  environmentId,
  plugin,
  busy,
  run,
}: {
  action: PluginAction;
  environmentId: EnvironmentId;
  plugin: Entry;
  busy: boolean;
  run: (action: PluginAction) => Promise<boolean>;
}) {
  const command = plugin.commands.find((command) => command.id === action.command);
  const allowed = useAtomValue(
    serverEnvironment.executePluginCommand.permissionAtom(
      environmentId,
      commandInput(plugin, command, action),
    ),
  );
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={!command || !allowed || busy}
      onClick={() => void run(action)}
    >
      {action.label}
    </Button>
  );
}
function PluginFormView({
  form: incoming,
  environmentId,
  plugin,
  busy,
  run,
}: {
  form: PluginForm;
  environmentId: EnvironmentId;
  plugin: Entry;
  busy: boolean;
  run: (action: PluginAction) => Promise<boolean>;
}) {
  const [snapshot, setSnapshot] = useState<PluginForm | null>(null);
  const form = snapshot ?? incoming;
  const [draft, setValues] = useState<PluginInput | null>(null);
  const values = { ...pluginFormDefaults(form), ...draft };
  const [invalid, setInvalid] = useState(false);
  const command = plugin.commands.find((command) => command.id === form.command);
  const action = { id: form.id, label: form.label, command: form.command, input: form.input };
  const allowed = useAtomValue(
    serverEnvironment.executePluginCommand.permissionAtom(
      environmentId,
      commandInput(plugin, command, action),
    ),
  );
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        const input = pluginFormInput(form, values);
        setInvalid(input === null);
        if (input !== null)
          void run({ ...action, input }).then((success) => {
            if (success) {
              setValues(null);
              setSnapshot(null);
            }
          });
      }}
    >
      {form.fields.map((field) => (
        <label key={field.name} className="block space-y-1 text-sm">
          <span>{field.label}</span>
          {field.kind === "boolean" ? (
            <input
              type="checkbox"
              checked={values[field.name] === true}
              disabled={busy || !allowed}
              onChange={(e) => {
                setSnapshot((current) => current ?? incoming);
                setValues({ ...values, [field.name]: e.target.checked });
              }}
            />
          ) : field.kind === "select" ? (
            <select
              className="w-full rounded-md border bg-background p-2"
              value={String(values[field.name] ?? "")}
              disabled={busy || !allowed}
              required={field.required}
              onChange={(e) => {
                setSnapshot((current) => current ?? incoming);
                setValues({ ...values, [field.name]: e.target.value });
              }}
            >
              <option value="">
                <T>Select…</T>
              </option>
              {field.options?.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          ) : field.kind === "multiline" ? (
            <Textarea
              value={String(values[field.name] ?? "")}
              required={field.required}
              disabled={busy || !allowed}
              onChange={(e) => {
                setSnapshot((current) => current ?? incoming);
                setValues({ ...values, [field.name]: e.target.value });
              }}
            />
          ) : field.kind === "image" ? (
            <input
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              disabled={busy || !allowed}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file || file.size > 64 * 1024) {
                  setInvalid(true);
                  return;
                }
                const reader = new FileReader();
                reader.onload = () => {
                  setSnapshot((current) => current ?? incoming);
                  setValues({ ...values, [field.name]: String(reader.result) });
                };
                reader.readAsDataURL(file);
              }}
            />
          ) : (
            <Input
              type={field.kind}
              step={field.kind === "number" ? "any" : undefined}
              value={String(values[field.name] ?? "")}
              autoComplete={field.kind === "password" ? "off" : undefined}
              required={field.required}
              disabled={busy || !allowed}
              onChange={(e) => {
                setSnapshot((current) => current ?? incoming);
                setValues({ ...values, [field.name]: e.target.value });
              }}
            />
          )}
        </label>
      ))}
      {invalid && (
        <p role="alert">
          <T>Complete the required fields with valid values.</T>
        </p>
      )}
      <Button size="sm" type="submit" disabled={!command || !allowed || busy}>
        {form.label}
      </Button>
    </form>
  );
}

function PluginCollection({
  block,
  select,
}: {
  block: Extract<import("@t3tools/contracts/plugins").PluginBlock, { kind: "collection" }>;
  select: (input: PluginInput) => void;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  return (
    <div className="space-y-2">
      <Input
        aria-label={gt`Search ${{ value0: block.label }}`}
        placeholder={gt`Search ${{ value0: block.label }}`}
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          if (block.queryField) select({ [block.queryField]: e.target.value });
        }}
      />
      <div className="max-h-48 space-y-1 overflow-y-auto" role="list" aria-label={block.label}>
        {block.items
          .filter(
            (item) =>
              block.queryField !== undefined ||
              `${item.label} ${item.search}`
                .toLocaleLowerCase()
                .includes(search.toLocaleLowerCase()),
          )
          .map((item) => (
            <div key={item.id} role="listitem">
              <Button variant="ghost" size="sm" onClick={() => select(item.input)}>
                {item.label}
              </Button>
            </div>
          ))}
      </div>
    </div>
  );
}

function PluginGraph({
  block,
  ...props
}: {
  block: Extract<import("@t3tools/contracts/plugins").PluginBlock, { kind: "graph" }>;
  environmentId: EnvironmentId;
  plugin: Entry;
  busy: boolean;
  run: (action: PluginAction) => Promise<boolean>;
}) {
  const layout = pluginGraphLayout(block.nodes);
  return (
    <div role="group" aria-label={block.label} className="overflow-x-auto">
      {block.nodes.map((node, i) => (
        <PluginGraphRow
          key={node.id}
          node={node}
          row={layout.rows[i]!}
          width={layout.width}
          {...props}
        />
      ))}
    </div>
  );
}
function PluginGraphRow({
  node,
  row,
  width,
  environmentId,
  plugin,
  busy,
  run,
}: {
  node: Extract<
    import("@t3tools/contracts/plugins").PluginBlock,
    { kind: "graph" }
  >["nodes"][number];
  row: ReturnType<typeof pluginGraphLayout>["rows"][number];
  width: number;
  environmentId: EnvironmentId;
  plugin: Entry;
  busy: boolean;
  run: (action: PluginAction) => Promise<boolean>;
}) {
  const command = plugin.commands.find((command) => command.id === node.action.command);
  const allowed = useAtomValue(
    serverEnvironment.executePluginCommand.permissionAtom(
      environmentId,
      commandInput(plugin, command, node.action),
    ),
  );
  return (
    <button
      type="button"
      disabled={busy || !command || !allowed}
      onClick={() => void run(node.action)}
      aria-label={`${node.action.label}: ${node.label}`}
      style={{ minWidth: width + 400 }}
      className="flex h-11 w-full items-center gap-3 rounded-sm text-left text-sm hover:bg-muted focus-visible:outline focus-visible:outline-ring disabled:opacity-50"
    >
      <svg width={width} height={44} className="shrink-0" aria-hidden="true">
        {row.paths.map((path) => (
          <path key={path.d} d={path.d} stroke={path.color} strokeWidth={2} fill="none" />
        ))}
        <circle cx={10 + row.column * 16} cy={22} r={4} fill={row.color} />
      </svg>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 overflow-hidden">
          {node.badges.map((badge) => (
            <span
              key={badge}
              className="max-w-40 shrink-0 truncate rounded border border-current px-1 text-xs text-primary"
            >
              {badge}
            </span>
          ))}
          <span className="truncate">{node.label}</span>
        </span>
        <span className="block truncate text-xs text-muted-foreground">{node.detail}</span>
      </span>
      <span className="pr-2 font-mono text-xs text-muted-foreground">{node.annotation}</span>
    </button>
  );
}

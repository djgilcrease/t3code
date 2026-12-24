import { T, useGT } from "gt-react";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { pluginDestinationLabel } from "@t3tools/client-runtime/plugins";
import { usePluginInstallation } from "@t3tools/client-runtime/plugin-installation";
import { PluginPanels } from "../components/plugins/PluginPanels";
import { EnvironmentScopeMenu } from "../components/settings/SettingsScopeSentence";
import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useEnvironments } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";

function PluginsSettings() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const machines = environments.map((entry) => ({
    ...entry,
    label: pluginDestinationLabel(
      entry,
      environments
        .filter((other) => other.environmentId !== entry.environmentId)
        .map((other) => other.label),
    ),
  }));
  const [machine, setMachine] = useState<EnvironmentId | null>(null);
  const installation = usePluginInstallation(serverEnvironment, machines);
  const targets = machines.filter((environment) =>
    machine === null
      ? environment.connection.phase === "connected"
      : environment.environmentId === machine,
  );
  return (
    <SettingsPageContainer>
      <div className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
        <span>
          <T>Installing plugins on</T>
        </span>
        <EnvironmentScopeMenu
          value={machine ? { machine } : {}}
          groups={[]}
          environments={environments}
          singleEnvironment={false}
          onChange={(next) => setMachine(next.machine ? (next.machine as EnvironmentId) : null)}
        />
      </div>
      <SettingsSection title={gt`Install plugin`}>
        <div className="space-y-4 p-4">
          <p className="text-sm text-muted-foreground">
            <T>
              All installs on machines connected when you press Install. Newly connected machines
              need another All install. Reconnect failed machines and retry below. Existing installs
              are kept, including their versions and settings.
            </T>
          </p>
          <p className="text-sm text-muted-foreground">
            <T>
              Plugins run trusted code. Each machine verifies and installs its latest stable
              repository version using its own Git credentials. Versions may differ. Plugin data,
              secrets, settings, and local paths are never copied.
            </T>
          </p>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void installation.run(targets.map((target) => target.environmentId));
            }}
          >
            <label className="min-w-48 flex-1 space-y-1 text-sm">
              <span>
                <T>Repository URL</T>
              </span>
              <Input
                type="url"
                required
                placeholder="https://github.com/owner/plugin"
                value={installation.repository}
                disabled={installation.busy}
                onChange={(event) => installation.setRepository(event.target.value)}
              />
            </label>
            <Button
              type="submit"
              size="sm"
              disabled={
                installation.busy || !installation.repository.trim() || targets.length === 0
              }
            >
              {installation.busy
                ? gt`Installing…`
                : machine === null
                  ? gt`Install on All`
                  : gt`Install on this machine`}
            </Button>
          </form>
          <div aria-live="polite" className="space-y-2">
            {installation.results.map((result) => (
              <div key={result.environmentId} className="space-y-1 text-sm">
                <p>
                  {machines.find((entry) => entry.environmentId === result.environmentId)?.label ??
                    result.environmentId}
                  : {result.detail}
                </p>
                {result.state !== "installed" && result.state !== "preserved" && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={installation.busy}
                    onClick={() => void installation.run([result.environmentId], true)}
                  >
                    <T>Retry this machine</T>
                  </Button>
                )}
              </div>
            ))}
          </div>
        </div>
      </SettingsSection>
      {targets.length === 0 && (
        <p className="text-sm text-muted-foreground">
          <T>No machines connected.</T>
        </p>
      )}
      {targets.map((environment) => (
        <SettingsSection key={environment.environmentId} title={environment.label}>
          {environment.connection.phase === "connected" ? (
            <div className="p-4">
              <PluginPanels environmentId={environment.environmentId} location="settings" />
            </div>
          ) : (
            <p>
              <T>Offline. Reconnect to manage plugins.</T>
            </p>
          )}
        </SettingsSection>
      ))}
    </SettingsPageContainer>
  );
}
export const Route = createFileRoute("/_chat/settings/plugins")({ component: PluginsSettings });

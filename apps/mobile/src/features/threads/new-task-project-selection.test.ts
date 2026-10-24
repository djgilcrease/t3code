import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type HomeProjectScope } from "../home/homeThreadList";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
  isSameRepository,
  newTaskDestination,
  newTaskListEnvironmentId,
  resolveDraftProjectSelection,
  resolveEnvironmentProjectMatch,
  resolveNewTaskScratchOption,
  resolveNewTaskEnvironmentProject,
  resolveNewTaskEnvironments,
} from "./new-task-project-selection";

function makeProject(
  id: string,
  environmentId = "environment",
  options: {
    readonly title?: string;
    readonly workspaceRoot?: string;
    readonly repositoryKey?: string;
  } = {},
): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(id),
    title: options.title ?? id,
    workspaceRoot: options.workspaceRoot ?? `/work/${id}`,
    repositoryIdentity: options.repositoryKey
      ? {
          canonicalKey: options.repositoryKey,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://${options.repositoryKey}.git`,
          },
        }
      : null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
}

function makeScope(projects: ReadonlyArray<EnvironmentProject>): HomeProjectScope {
  return {
    key: "github.com/t3tools/t3code",
    title: "T3 Code",
    representative: projects[0]!,
    projects,
    projectRefs: projects.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    pinned: false,
    archived: false,
  };
}

describe("getProjectScopeSelectionTarget", () => {
  it("prefers a connected copy of a project that spans environments", () => {
    const mac = makeProject("t3code", "mac");
    const server = makeProject("t3code", "server");
    const target = (connected: ReadonlyArray<string>, preferred: string | null = null) =>
      getProjectScopeSelectionTarget(
        makeScope([mac, server]),
        preferred === null ? null : EnvironmentId.make(preferred),
        new Set(connected.map((id) => EnvironmentId.make(id))),
      );
    expect(target(["server"])).toBe(server);
    expect(target(["server"], "mac")).toBe(server);
    expect(target(["mac", "server"], "server")).toBe(server);
    expect(target(["mac", "server"])).toBe(mac);
    // With nothing connected, the usual order still applies.
    expect(target([], "server")).toBe(server);
    expect(target([])).toBe(mac);
  });
});

describe("filterProjectScopes", () => {
  it("finds a project typed without its accents", () => {
    const composed = makeScope([makeProject("cv", "environment", { title: "Résumé" })]);
    const decomposed = makeScope([
      makeProject("cv", "environment", { title: "Re\u0301sume\u0301" }),
    ]);
    expect(filterProjectScopes([composed], "resume")).toEqual([composed]);
    expect(filterProjectScopes([decomposed], "résumé")).toEqual([decomposed]);
  });
});

describe("newTaskListEnvironmentId", () => {
  it("reads a disabled or removed host's filter as all environments, like the thread list", () => {
    const disabled = EnvironmentId.make("disabled");
    const enabled = EnvironmentId.make("enabled");
    const environments = [
      { environmentId: disabled, isEnabled: false },
      { environmentId: enabled, isEnabled: true },
    ];

    expect(newTaskListEnvironmentId(disabled, environments)).toBeNull();
    expect(newTaskListEnvironmentId(EnvironmentId.make("removed"), environments)).toBeNull();
    expect(newTaskListEnvironmentId(enabled, environments)).toBe(enabled);
  });
});

describe("resolveEnvironmentProjectMatch", () => {
  it("follows the same repository onto the target machine", () => {
    const selected = makeProject("t3code", "mac", { repositoryKey: "github.com/t3tools/t3code" });
    const target = [
      makeProject("other", "server", { repositoryKey: "github.com/t3tools/other" }),
      makeProject("t3code-clone", "server", { repositoryKey: "github.com/t3tools/t3code" }),
    ];
    expect(resolveEnvironmentProjectMatch(target, selected)).toBe(target[1]);
    expect(isSameRepository(target[1]!, selected)).toBe(true);
  });

  it("keeps the folder of the repository on the target machine", () => {
    const repositoryKey = "github.com/t3tools/t3code";
    const at = (id: string, environmentId: string, rootPath: string, folder: string) => {
      const project = makeProject(id, environmentId, {
        repositoryKey,
        workspaceRoot: `${rootPath}${folder}`,
      });
      return { ...project, repositoryIdentity: { ...project.repositoryIdentity!, rootPath } };
    };
    const root = at("root", "server", "/srv/t3code", "");
    const web = at("web", "server", "/srv/t3code", "/apps/web");

    expect(
      resolveEnvironmentProjectMatch([root, web], at("mine", "mac", "/work/t3code", "/apps/web")),
    ).toBe(web);
    expect(resolveEnvironmentProjectMatch([web, root], at("mine", "mac", "/work/t3code", ""))).toBe(
      root,
    );
    // Without that folder on the target, the repository's first project is still the match.
    expect(
      resolveEnvironmentProjectMatch([root], at("mine", "mac", "/work/t3code", "/apps/web")),
    ).toBe(root);
  });
});

  it("requires explicit identity for non-Git copies and respects separate mode", () => {
    const groupingIdentity = "39c61a1b-8a64-43a6-9da5-65c15da93d52";
    const selected = { ...makeProject("sdk", "mac"), groupingIdentity };
    const unrelated = makeProject("sdk", "server");
    const target = { ...makeProject("copy", "server"), groupingIdentity };
    expect(resolveEnvironmentProjectMatch([unrelated], selected)).toBeNull();
    expect(resolveEnvironmentProjectMatch([unrelated, target], selected)).toBe(target);
    expect(isSameRepository(target, selected)).toBe(false);
    expect(
      resolveEnvironmentProjectMatch([target], selected, {
        sidebarProjectGroupingMode: "separate",
        sidebarProjectGroupingOverrides: {},
      }),
    ).toBeNull();
    expect(
      resolveEnvironmentProjectMatch([unrelated], { ...selected, groupingIdentity: null }),
    ).toBeNull();
  });
  it("does not switch to unrelated repositories or first-project fallbacks", () => {
    const selected = makeProject("sdk", "mac", { repositoryKey: "github.com/g/sdk" });
    const fork = makeProject("sdk", "server", { repositoryKey: "github.com/other/sdk" });
    expect(resolveEnvironmentProjectMatch([fork], selected)).toBeNull();
    expect(isSameRepository(fork, selected)).toBe(false);
    expect(resolveEnvironmentProjectMatch([], selected)).toBeNull();
  });
});

describe("resolveNewTaskEnvironmentProject", () => {
  const settings = {
    sidebarProjectGroupingMode: "repository" as const,
    sidebarProjectGroupingOverrides: {},
  };

  it("routes duplicate physical records using the same inherited Git identity as project grouping", () => {
    const older = makeProject("older", "mac", {
      workspaceRoot: "/sdk",
      repositoryKey: "github.com/g/sdk",
    });
    const selectedProject = {
      ...makeProject("newer", "mac", { workspaceRoot: "/sdk" }),
      groupingIdentity: "39c61a1b-8a64-43a6-9da5-65c15da93d52",
      updatedAt: "2026-07-02T00:00:00.000Z",
    };
    const remote = makeProject("copy", "server", { repositoryKey: "github.com/g/sdk" });
    const projects = [selectedProject, older, remote];
    expect(
      resolveNewTaskEnvironmentProject({
        environmentId: remote.environmentId,
        projects,
        selectedProject,
        pendingProject: null,
        settings,
      }),
    ).toBe(remote);
    expect(
      resolveNewTaskEnvironments({
        projects,
        selectedProject,
        settings,
        pendingTaskEnvironmentId: null,
        savedConnectionsById: {
          mac: { environmentLabel: "Mac" },
          server: { environmentLabel: "Server" },
        },
      }).map((environment) => environment.environmentId),
    ).toEqual(["mac", "server"]);
  });

  it("preserves the queued project's identity when its host has no loaded projects", () => {
    const pendingProject = makeProject("queued-project", "offline");
    const unrelated = makeProject("unrelated", "server");
    const input = {
      environmentId: pendingProject.environmentId,
      projects: [unrelated],
      selectedProject: pendingProject,
      pendingProject,
      settings,
    };
    expect(resolveNewTaskEnvironmentProject(input)).toBe(pendingProject);
    // Returning to the task's own host must also preserve its stamped project.
    expect(resolveNewTaskEnvironmentProject({ ...input, selectedProject: unrelated })).toBe(
      pendingProject,
    );
    expect(
      resolveNewTaskEnvironmentProject({ ...input, environmentId: unrelated.environmentId }),
    ).toBeNull();
  });

  it("switches within the explicit group without reusing the queued project on another host", () => {
    const groupingIdentity = "39c61a1b-8a64-43a6-9da5-65c15da93d52";
    const pendingProject = { ...makeProject("sdk", "mac"), groupingIdentity };
    const copy = { ...makeProject("sdk-copy", "server"), groupingIdentity };
    const input = {
      environmentId: copy.environmentId,
      projects: [pendingProject, copy],
      selectedProject: pendingProject,
      pendingProject,
      settings,
    };
    expect(resolveNewTaskEnvironmentProject(input)).toBe(copy);
    expect(resolveNewTaskEnvironmentProject({ ...input, projects: [] })).toBeNull();
    expect(
      resolveNewTaskEnvironmentProject({
        ...input,
        settings: { ...settings, sidebarProjectGroupingMode: "separate" },
      }),
    ).toBeNull();
  });
});

describe("resolveNewTaskEnvironments", () => {
  const settings = {
    sidebarProjectGroupingMode: "repository" as const,
    sidebarProjectGroupingOverrides: {},
  };
  const savedConnectionsById = {
    mac: { environmentLabel: "Mac" },
    server: { environmentLabel: "Server" },
  };

  it("retains the queued task's machine and label while its project shell is absent", () => {
    const missingProject = makeProject("removed", "mac");
    expect(
      resolveNewTaskEnvironments({
        projects: [makeProject("unrelated", "mac"), makeProject("other", "server")],
        selectedProject: missingProject,
        settings,
        savedConnectionsById,
        pendingTaskEnvironmentId: missingProject.environmentId,
      }),
    ).toEqual([{ environmentId: "mac", environmentLabel: "Mac" }]);
  });

  it("lists only registered hosts of the explicit group and deduplicates the task's host", () => {
    const groupingIdentity = "39c61a1b-8a64-43a6-9da5-65c15da93d52";
    const selectedProject = { ...makeProject("sdk", "mac"), groupingIdentity };
    const input = {
      projects: [
        selectedProject,
        { ...makeProject("copy", "server"), groupingIdentity },
        { ...makeProject("copy", "unsaved"), groupingIdentity },
      ],
      selectedProject,
      settings,
      savedConnectionsById,
      pendingTaskEnvironmentId: selectedProject.environmentId,
    };
    expect(resolveNewTaskEnvironments(input)).toEqual([
      { environmentId: "mac", environmentLabel: "Mac" },
      { environmentId: "server", environmentLabel: "Server" },
    ]);
    expect(
      resolveNewTaskEnvironments({
        ...input,
        settings: { ...settings, sidebarProjectGroupingMode: "separate" },
      }),
    ).toEqual([{ environmentId: "mac", environmentLabel: "Mac" }]);
  });

  it("does not offer unrelated machines for an ordinary draft with a missing project", () => {
    expect(
      resolveNewTaskEnvironments({
        projects: [makeProject("other", "server")],
        selectedProject: makeProject("missing", "mac"),
        settings,
        savedConnectionsById,
        pendingTaskEnvironmentId: null,
      }),
    ).toEqual([]);
  });
});

describe("resolveDraftProjectSelection", () => {
  const projects = [makeProject("t3code"), makeProject("t3code-2")];
  const draft = { incomingShareId: undefined, pickerClosed: false };

  it("selects the only logical project for shared content", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        incomingShareId: "share",
      }),
    ).toEqual({ kind: "select", project: projects[0] });
  });

  it("dismisses the draft when the first picker closes without a choice", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "dismiss" });
  });

  it("keeps the draft when the picker closes after a choice", () => {
    expect(
      resolveDraftProjectSelection("environment:t3code-2", projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "preserve" });
  });
});

describe("newTaskDestination", () => {
  const picker = { draft: { requestId: "request" } };

  function destination(options: {
    readonly useLastProject: boolean | undefined;
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly current?: EnvironmentProject;
    readonly filtered?: EnvironmentProject;
    readonly last?: { readonly environmentId: string; readonly projectId: string };
  }) {
    return newTaskDestination({
      projects: options.projects,
      requestId: "request",
      useLastProject: options.useLastProject,
      currentProject: options.current && {
        environmentId: options.current.environmentId,
        projectId: options.current.id,
      },
      filteredProject: options.filtered && {
        environmentId: options.filtered.environmentId,
        projectId: options.filtered.id,
      },
      lastProject: options.last,
      onReadyMachine: (project) => project,
    });
  }

  it("starts in the current thread's project ahead of the filtered and remembered ones", () => {
    const projects = [makeProject("remembered"), makeProject("current", "other-environment")];
    expect(
      destination({
        useLastProject: true,
        projects,
        current: projects[1],
        filtered: projects[0],
        last: { environmentId: "environment", projectId: "remembered" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "other-environment", projectId: "current" },
    });
  });

  it("starts in the remembered project of its own environment when there is no current one", () => {
    const projects = [makeProject("chosen"), makeProject("chosen", "other-environment")];
    expect(
      destination({
        useLastProject: true,
        projects,
        last: { environmentId: "other-environment", projectId: "chosen" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "other-environment", projectId: "chosen" },
    });
  });

  it("always opens the picker when the preference is off", () => {
    const only = makeProject("only");
    expect(
      destination({
        useLastProject: false,
        projects: [only],
        current: only,
        filtered: only,
        last: { environmentId: "environment", projectId: "only" },
      }),
    ).toEqual(picker);
  });
});

describe("resolveNewTaskScratchOption", () => {
  const environmentId = EnvironmentId.make("environment");
  const otherId = EnvironmentId.make("other");

  it("keeps the selected environment when every offering environment is connected", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [
          { environmentId: otherId, connectionState: "connected" },
          { environmentId, connectionState: "connected" },
        ],
        serverConfigs: new Map([
          [environmentId, { scratchWorkspaceRoot: "/scratch" }],
          [otherId, { scratchWorkspaceRoot: "/other-scratch" }],
        ]),
        selectedEnvironmentId: environmentId,
      }),
    ).toEqual({ environmentId, ready: true });
  });
});

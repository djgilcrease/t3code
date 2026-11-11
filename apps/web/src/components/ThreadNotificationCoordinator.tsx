import { getMessages, msg, mSource } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import {
  clientNotificationRevisionId,
  resolveClientNoticeRoute,
  resolvePluginNotificationRoute,
} from "@t3tools/client-runtime/notificationRouting";
import { pluginCatalogsAtom } from "../state/plugins";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Option from "effect/Option";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { serverEnvironment } from "../state/server";
import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { resolveThreadOpenRoute } from "../lib/sideChatPane";
import { isWindowsPlatform, randomUUID } from "../lib/utils";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  createThreadNotificationGate,
  isSnoozedForNotification,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { isThreadPoppedOut, isThreadPopoutFocused, revealThreadPopout } from "../threadPopoutStore";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScope,
} from "../sidebarProjectGrouping";
import { useUiStateStore } from "../uiStateStore";
import { environmentProjects } from "../state/projects";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { setToastNotificationRouter, toastManager } from "./ui/toast";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadListStatus;
}

type ToastId = ReturnType<typeof toastManager.add>;

const RESTING_STATUSES: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "idle",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

/** No run is working or queued, and no background work holds the last run's completion. */
const isAtRest = (thread: OrchestrationV2ThreadShell) =>
  RESTING_STATUSES.has(thread.status) && (thread.pendingBackgroundTasks ?? []).length === 0;

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  reconnecting: boolean;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const deliveredNotices = new Set<string>();
  const pending = new Map<
    string,
    {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      notification: Notification;
      visitedAtMs: number;
    }
  >();
  const badged = new Set<string>();
  const macDesktop = window.desktopBridge?.getClientPlatform() === "darwin";
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  let notificationSequence = 0;
  let scopedProjectKeys: ReadonlySet<string> | null = null;
  const inProjectScope = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) =>
    scopedProjectKeys === null || scopedProjectKeys.has(`${environmentId}:${thread.projectId}`);

  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  /** Whether the main window shows the thread: on its own route, or a side chat as the open panel tab. */
  const isOnScreen = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) => {
    const active = activeThread();
    if (active.environmentId !== environmentId || active.threadId === undefined) return false;
    if (active.threadId === thread.id) return true;
    if (thread.lineage.sideChat !== true) return false;
    const activeRef = { environmentId, threadId: active.threadId };
    if (isThreadPoppedOut(activeRef)) return false;
    const surface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeRef,
    );
    return surface?.kind === "thread" && surface.threadId === thread.id;
  };
  const visitedAtMs = (thread: EnvironmentThreadShell) =>
    thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NEGATIVE_INFINITY;
  const forgetNotification = (tag: string, notification: Notification) => {
    if (pending.get(tag)?.notification !== notification) return;
    pending.delete(tag);
    if (badged.delete(tag)) setNotificationBadge(badged.size);
  };
  const trackNotification = (
    environmentId: EnvironmentId,
    thread: EnvironmentThreadShell,
    notification: Notification,
  ) => {
    const tag = threadNotificationTag(environmentId, thread.id);
    pending.get(tag)?.notification.close();
    pending.set(tag, {
      environmentId,
      threadId: thread.id,
      notification,
      visitedAtMs: visitedAtMs(thread),
    });
    badged.add(tag);
    setNotificationBadge(badged.size);
    if (macDesktop) {
      notification.addEventListener("close", () => forgetNotification(tag, notification));
    }
  };
  const closeVisitedPending = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) => {
    const tag = threadNotificationTag(environmentId, thread.id);
    const entry = pending.get(tag);
    if (entry === undefined || !(visitedAtMs(thread) > entry.visitedAtMs)) return;
    // Refocusing the already-open thread also marks it visited.
    if (macDesktop) {
      if (
        (document.hasFocus() && isOnScreen(environmentId, thread)) ||
        isThreadPopoutFocused(entry)
      )
        return;
    }
    entry.notification.close();
    forgetNotification(tag, entry.notification);
  };
  // Toast ids by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<string, Array<ToastId>>();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((id) => id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (shouldClose: (key: string) => boolean) => {
    for (const [key, toastIds] of openToasts) {
      if (!shouldClose(key)) continue;
      for (const toastId of toastIds) toastManager.close(toastId);
      openToasts.delete(key);
    }
  };
  const closeMatchingNotifications = (shouldClose: (key: string) => boolean) => {
    closeToasts(shouldClose);
    const count = badged.size;
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
      badged.delete(tag);
    }
    if (count !== badged.size) setNotificationBadge(badged.size);
  };
  const closeOpenedThreadNotifications = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
    if (macDesktop) {
      const tag = threadNotificationTag(environmentId, threadId);
      const entry = pending.get(tag);
      if (entry && !badged.has(tag)) {
        entry.notification.close();
        forgetNotification(tag, entry.notification);
      }
    }
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => {
      const ref = parseThreadKey(key);
      const state = watched.get(ref.environmentId)?.previous.get(ref.threadId);
      return (
        hidden.has(key) ||
        (live !== null && !live.has(key)) ||
        (scopedProjectKeys !== null && (!state || !inProjectScope(ref.environmentId, state.thread)))
      );
    };
    closeMatchingNotifications(shouldClose);
  };
  const clearBadge = () => {
    badged.clear();
    setNotificationBadge(0);
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    clearBadge();
  };
  // macOS can focus T3 before Notification Center finishes delivery. Withdrawing then
  // leaves an empty banner with no click target. Let the user open or dismiss it.
  const clearOnFocus = macDesktop ? clearBadge : clearPending;

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
    m: MessageResolver,
  ) => {
    const { thread, status } = state;
    if (
      !inProjectScope(environmentId, thread) ||
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: thread.id }))
    )
      return;
    const { notificationMode, inAppNotificationsEnabled, notificationsOnlyWhenNeeded } =
      getClientSettings();
    // Only when needed quiets sounds and system notifications for finished turns; toasts are their own setting.
    const nativeMode =
      kind === "completion" &&
      !resolveThreadAlertKinds(notificationsOnlyWhenNeeded).notifyOnCompletion
        ? "off"
        : notificationMode;
    const effectivePreferences = () => {
      const route = resolvePluginNotificationRoute(
        registry.get(pluginCatalogsAtom).find((entry) => entry.environmentId === environmentId)
          ?.catalog ?? null,
        {
          kind:
            kind === "completion"
              ? "completion"
              : status === "approval"
                ? "approval"
                : status === "limited"
                  ? "usage-limit"
                  : status === "failed"
                    ? "failure"
                    : status === "request"
                      ? "guest-request"
                      : "input",
          projectId: state.raw.projectId,
          provider: state.raw.providerInstanceId,
        },
      );
      return route
        ? {
            notificationMode:
              route.mode === "inherit" ? nativeMode : route.mode,
            inAppNotificationsEnabled: route.inApp,
          }
        : { notificationMode: nativeMode, inAppNotificationsEnabled };
    };
    const { notificationMode: mode, inAppNotificationsEnabled: effectiveInApp } = effectivePreferences();
    const active = activeThread();
    const title =
      kind === "completion"
        ? m(msg("Thread completed"))
        : status === "approval"
          ? m(msg("Approval needed"))
          : status === "limited"
            ? m(msg("Usage limit reached"))
            : status === "failed"
              ? m(msg("Thread failed"))
              : status === "request"
                ? m(msg("Guest request"))
                : m(msg("Input needed"));
    if (hasNotificationSound(mode)) {
      void playNotificationSound(kind, () =>
        hasNotificationSound(effectivePreferences().notificationMode),
      );
    }
    const threadRef = { environmentId, threadId: thread.id };
    // A thread watched in its own focused window needs no toast or OS notification.
    if (isThreadPopoutFocused(threadRef)) return;
    const openThread = () =>
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: resolveThreadOpenRoute(threadRef, thread, false),
      });
    if (
      inAppNotificationsEnabled &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      // The main window has only a placeholder for a popped-out thread.
      (!isOnScreen(environmentId, thread) || isThreadPoppedOut(threadRef))
    ) {
      const toastKey = threadKey({ environmentId, threadId: thread.id });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: kind === "completion" ? "success" : status === "failed" ? "error" : "warning",
        title,
        description: thread.title,
        data: {
          notificationOrigin: "thread",
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : status === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : status === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            if (revealThreadPopout(threadRef)) return;
            openThread();
          },
        },
      });
      openToasts.set(toastKey, [...(openToasts.get(toastKey) ?? []), toastId]);
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    const windows = isWindowsPlatform(navigator.platform);
    const tag = threadNotificationTag(environmentId, thread.id);
    try {
      const notification = new Notification(title, {
        body: thread.title,
        // Closing the previous banner must not withdraw its replacement with the same native ID.
        tag: windows || macDesktop ? `${tag}-${(notificationSequence += 1)}` : tag,
        silent: true,
        // Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: kind === "completion" && windows,
      });
      trackNotification(environmentId, thread, notification);
      notification.addEventListener("click", () => {
        notification.close();
        forgetNotification(tag, notification);
        if (revealThreadPopout(threadRef)) return;
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        openThread();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    for (const rawThread of threads) {
      const sideChat = rawThread.lineage.sideChat === true;
      if (
        !sideChat &&
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      // A side chat first seen at rest has nothing to announce, so it is tracked from its next run.
      if (sideChat && prior === undefined && isAtRest(rawThread)) continue;
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      let status = resolveThreadListStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      // A side chat's requests notify through its parent.
      const needsAttention =
        status === "failed" ||
        status === "limited" ||
        (!sideChat &&
          (status === "input" ||
            status === "action" ||
            status === "request" ||
            status === "approval"));
      const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? `${status}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${status}`;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled = completed && !monitorHoldsWakeCompletion(rawThread);
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention,
        requestId,
        settled,
        completedAt: settled ? completedAt : null,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
      closeVisitedPending(environmentId, thread);
    }
    entry.reconnecting = false;
    entry.previous = next;
    entry.gate.retain(new Set(next.keys()));
    const now = Date.now();
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, prior, state, {
        archived: state.thread.archivedAt !== null,
        quiet:
          state.raw.latestRunStopRequested === true ||
          state.raw.latestRunQuiet === true ||
          !inProjectScope(environmentId, state.thread),
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      });
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.previous.get(threadId);
        if (!state) return;
        void getMessages().then((m) => {
          if (watched.get(environmentId) !== entry) return;
          const current = entry.previous.get(threadId);
          if (current && visitedAtMs(current.thread) <= visitedAtMs(state.thread)) {
            present(environmentId, state, kind, m);
          }
        });
      }),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        const nextThreads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (nextThreads !== null) {
          // Cursor and project events keep the thread snapshot. Requests and delegated
          // visibility are subscribed separately, so changes there still get observed.
          if (threads === nextThreads) return;
          threads = nextThreads;
          observeThreads(environmentId, entry, threads);
          return;
        }
        // Clear the comparison on disconnect so a reconnect observes even the same rows.
        threads = null;
        entry.reconnecting = true;
        entry.gate.pause();
      },
      { immediate: true },
    );
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const catalogs = registry.get(pluginCatalogsAtom);
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    const environmentIds = registry
      .get(environmentSummaries.environmentIdsAtom)
      .filter(
        (environmentId) =>
          enabled ||
          catalogs
            .find((entry) => entry.environmentId === environmentId)
            ?.catalog?.plugins.some(
              (plugin) =>
                plugin.status === "active" &&
                plugin.notificationRoutes?.some(
                  (route) =>
                    (route.inApp || route.mode !== "off") &&
                    route.events.some((kind) =>
                      [
                        "completion",
                        "input",
                        "approval",
                        "failure",
                        "usage-limit",
                        "guest-request",
                      ].includes(kind),
                    ),
                ),
            ),
      );
    if (environmentIds.length === 0) closeToasts(() => true);
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeMatchingNotifications((key) => !activeIds.has(parseThreadKey(key).environmentId));
  };

  let appliedMode: string | null = null;
  let nativeListening = false;
  let soundListening = false;
  let stopNativeListeners = () => {};
  let stopSoundListeners = () => {};
  const stopModeListeners = () => {
    stopNativeListeners();
    stopSoundListeners();
  };
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    const routes = registry
      .get(pluginCatalogsAtom)
      .flatMap((entry) =>
        (entry.catalog?.plugins ?? []).flatMap((plugin) =>
          plugin.status === "active" ? (plugin.notificationRoutes ?? []) : [],
        ),
      );
    if (nextMode !== appliedMode) {
      appliedMode = nextMode;
      clearPending();
    }
    const native =
      hasDesktopNotifications(nextMode) ||
      routes.some((route) => route.mode !== "inherit" && hasDesktopNotifications(route.mode));
    const sound =
      hasNotificationSound(nextMode) ||
      routes.some((route) => route.mode !== "inherit" && hasNotificationSound(route.mode));
    if (native !== nativeListening) {
      nativeListening = native;
      stopNativeListeners();
      stopNativeListeners = () => {};
      if (native) {
        const unsubscribe = window.desktopBridge?.onNotificationBadgeClear(clearOnFocus);
        window.addEventListener("focus", clearOnFocus);
        stopNativeListeners = () => {
          unsubscribe?.();
          window.removeEventListener("focus", clearOnFocus);
          clearPending();
        };
      }
    }
    if (sound !== soundListening) {
      soundListening = sound;
      stopSoundListeners();
      stopSoundListeners = () => {};
      if (sound) {
        if (window.desktopBridge) unlockNotificationAudio();
        document.addEventListener("pointerdown", unlockNotificationAudio);
        document.addEventListener("keydown", unlockNotificationAudio);
        stopSoundListeners = () => {
          document.removeEventListener("pointerdown", unlockNotificationAudio);
          document.removeEventListener("keydown", unlockNotificationAudio);
        };
      }
    }
  };

  const syncProjectScope = () => {
    const settings = selectProjectGroupingSettings(getClientSettings());
    const groups = buildSidebarProjectSnapshots(
      {
        projects: registry.get(environmentProjects.projectsAtom),
        settings,
        groupScratchProjects: true,
        primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
        resolveEnvironmentLabel: () => null,
      },
      mSource,
    );
    const scope = resolveSidebarProjectScope({
      groups,
      keys: useUiStateStore.getState().sidebarProjectScopeKeys,
      settings,
    });
    scopedProjectKeys = scope.scopedProjectKeys;
    closeHiddenPending();
  };
  const unsubscribeProjectScope = useUiStateStore.subscribe((state, previous) => {
    if (state.sidebarProjectScopeKeys !== previous.sidebarProjectScopeKeys) syncProjectScope();
  });
  const unsubscribeProjects = [
    registry.subscribe(environmentProjects.projectsAtom, syncProjectScope),
    registry.subscribe(primaryEnvironmentIdAtom, syncProjectScope),
  ];
  const onSettings = () => {
    syncProjectScope();
    applyMode();
    syncEnvironments();
  };
  setToastNotificationRouter((options) => {
    if (options.data?.notificationOrigin) return undefined;
    const ref = options.data?.threadRef;
    const source = ref ? registry.get(environmentThreadShells.quietThreadShellAtom(ref)) : null;
    const sourceEnvironmentId = options.data?.notificationEnvironmentId ?? ref?.environmentId;
    const sourceProjectId = options.data?.notificationProjectId ?? source?.projectId;
    const sourceProvider = source?.runtime?.providerInstanceId ?? source?.modelSelection.instanceId;
    const event = {
      kind: options.data?.notificationKind ?? "notice",
      ...(sourceEnvironmentId ? { environmentId: sourceEnvironmentId } : {}),
      ...(sourceProjectId ? { projectId: sourceProjectId } : {}),
      ...(sourceProvider ? { provider: sourceProvider } : {}),
    };
    const routing = resolveClientNoticeRoute(registry.get(pluginCatalogsAtom), event);
    if (!routing) return undefined;
    const mode =
      routing.route.mode === "inherit" ? getClientSettings().notificationMode : routing.route.mode;
    const title = typeof options.title === "string" ? options.title : "T3 Code notice";
    const description = typeof options.description === "string" ? options.description : undefined;
    const interactive =
      options.actionProps ||
      options.onRemove ||
      options.data?.onClose ||
      options.data?.additionalActions?.length ||
      options.data?.secondaryActionProps ||
      options.data?.expandableContent ||
      options.type === "loading" ||
      typeof options.title !== "string" ||
      (options.description != null && typeof options.description !== "string");
    const id = clientNotificationRevisionId(
      options.id ?? randomUUID(),
      `${options.type}:${title}:${description ?? ""}`,
    );
    if (deliveredNotices.has(id)) return routing.route.inApp || Boolean(interactive);
    deliveredNotices.add(id);
    if (deliveredNotices.size > 1000)
      deliveredNotices.delete(deliveredNotices.values().next().value!);
    if (routing.command) {
      const environmentId = EnvironmentId.make(routing.environmentId);
      const input = {
        pluginId: routing.pluginId,
        commandId: routing.command.id,
        permission: routing.command.permission,
        input: {
          id,
          kind: options.data?.notificationKind ?? "notice",
          title: title.slice(0, 200),
          ...(routing.route.includeDescription && description
            ? { description: description.slice(0, 16384) }
            : {}),
          path: options.data?.notificationPath ?? window.location.pathname,
          ...(sourceProjectId ? { projectId: sourceProjectId } : {}),
          ...(sourceProvider ? { provider: sourceProvider } : {}),
        },
      };
      if (registry.get(serverEnvironment.executePluginCommand.permissionAtom(environmentId, input)))
        void runAtomCommand(
          registry,
          serverEnvironment.executePluginCommand,
          { environmentId, input },
          { reportFailure: false, reportDefect: false },
        );
    }
    if (hasNotificationSound(mode))
      void playNotificationSound(options.type === "success" ? "completion" : "input", () => {
        const current = resolveClientNoticeRoute(registry.get(pluginCatalogsAtom), event);
        return (
          current !== undefined &&
          hasNotificationSound(
            current.route.mode === "inherit"
              ? getClientSettings().notificationMode
              : current.route.mode,
          )
        );
      });
    if (
      hasDesktopNotifications(mode) &&
      typeof Notification !== "undefined" &&
      Notification.permission === "granted" &&
      !(document.visibilityState === "visible" && document.hasFocus())
    ) {
      try {
        const notification = new Notification(title, {
          ...((options.data?.notificationNativeDescription ?? description) === undefined
            ? {}
            : { body: options.data?.notificationNativeDescription ?? description! }),
          tag: id,
          silent: true,
        });
        notification.addEventListener("click", () => {
          notification.close();
          window.focus();
          void window.desktopBridge?.revealWindow().catch(() => undefined);
          options.data?.notificationAction?.();
        });
      } catch {
        return true;
      }
    }
    return routing.route.inApp || Boolean(interactive);
  });
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeRouting = registry.subscribe(pluginCatalogsAtom, onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadNotifications);
  onSettings();

  return () => {
    setToastNotificationRouter(undefined);
    unsubscribeSettings();
    unsubscribeProjectScope();
    for (const unsubscribe of unsubscribeProjects) unsubscribe();
    unsubscribeRouting();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
  };
}

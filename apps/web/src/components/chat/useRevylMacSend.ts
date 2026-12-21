import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, RevylMacEnsureInput, RevylMacJob } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";
import { flushSync } from "react-dom";

import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { environmentCatalog } from "../../connection/catalog";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useClientSettings } from "../../hooks/useSettings";
import { moveDraftToProject } from "../../lib/moveDraftToProject";
import { readProjects } from "../../state/entities";
import { readEnvironment } from "../../state/environments";
import { revylMacCommands, useRevylMacClientStore } from "../../state/revylMac";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

const JOB_TIMEOUT_MS = 40 * 60_000;
const CONNECT_TIMEOUT_MS = 5 * 60_000;

const pause = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

async function waitUntil<T>(read: () => T | null, timeoutMs: number, onTick?: () => void) {
  const deadline = Date.now() + timeoutMs;
  for (let tick = 0; Date.now() < deadline; tick++) {
    const value = read();
    if (value !== null) return value;
    if (tick % 10 === 9) onTick?.();
    await pause(1_000);
  }
  return null;
}

const isConnected = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.connection.phase === "connected";

/**
 * The Revyl Mac a new thread drafted in this local project would run on, so the composer offers
 * that Mac's agents. Null when the draft stays on this device.
 */
export function useRevylMacDraftTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly isDraft: boolean;
  readonly isServerThread: boolean;
  readonly activeProjectIsScratch: boolean;
}): EnvironmentId | null {
  const enabled = useClientSettings((settings) => settings.revylMacAutoRun);
  const target = useRevylMacClientStore((state) =>
    state.holderEnvironmentId === input.environmentId && state.connectEmail
      ? (state.status?.computers.find((computer) => computer.environmentId !== null)
          ?.environmentId ?? null)
      : null,
  );
  return enabled && input.isDraft && !input.isServerThread && !input.activeProjectIsScratch
    ? target
    : null;
}

/**
 * Sends from this device run on a Revyl Mac when Run on Revyl Macs is on: a new thread in a local
 * project first has its project brought to the Mac, and a message to a Mac that is asleep wakes it.
 * Returns null when the send needs none of that, else whether it may go ahead once it settles.
 */
export function useRevylMacSend(input: {
  readonly environmentId: EnvironmentId;
  readonly draftId: DraftId | null;
  readonly isServerThread: boolean;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
  readonly isGitRepo: boolean;
}) {
  const m = useMessages();
  const enabled = useClientSettings((settings) => settings.revylMacAutoRun);
  const ensure = useAtomCommand(revylMacCommands.ensure, { reportFailure: false });
  const retry = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const fail = (description: string): false => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not start your Revyl Mac")),
        description,
      }),
    );
    return false;
  };

  const runJob = async (job: RevylMacEnsureInput, holder: EnvironmentId) => {
    const started = await ensure({ environmentId: holder, input: job });
    if (started._tag !== "Success") {
      return fail(thrownErrorMessage(squashAtomCommandFailure(started), m) ?? "");
    }
    useRevylMacClientStore.setState({ status: started.value });
    const matches = (candidate: RevylMacJob) =>
      candidate.workspaceRoot === job.workspaceRoot &&
      (job.workspaceRoot !== null || candidate.computerId === job.computerId);
    const settled = await waitUntil(() => {
      const current = useRevylMacClientStore.getState().status?.jobs.find(matches);
      return current && (current.phase === "ready" || current.phase === "failed") ? current : null;
    }, JOB_TIMEOUT_MS);
    if (settled === null) return fail(m(msg("The Mac took too long to start.")));
    if (settled.phase === "failed") return fail(settled.error ?? "");
    return settled;
  };

  const waitForConnection = async (environmentId: EnvironmentId) => {
    const connected = await waitUntil(
      () => (isConnected(environmentId) ? true : null),
      CONNECT_TIMEOUT_MS,
      () => {
        if (readEnvironment(environmentId) !== null) void retry(environmentId);
      },
    );
    return connected ?? fail(m(msg("The Mac is running but did not connect. Try again.")));
  };

  const bringProjectToMac = async (
    draftId: DraftId,
    project: EnvironmentProject,
    holder: EnvironmentId,
    connectEmail: string,
  ) => {
    const job = await runJob(
      {
        workspaceRoot: project.workspaceRoot,
        title: project.title,
        computerId: null,
        connectEmail,
      },
      holder,
    );
    if (job === false || job.environmentId === null) return false;
    const environmentId = job.environmentId;
    if (!(await waitForConnection(environmentId))) return false;
    const remote = await waitUntil(
      () =>
        readProjects().find(
          (candidate) =>
            candidate.environmentId === environmentId &&
            candidate.workspaceRoot === job.remoteWorkspaceRoot,
        ) ?? null,
      CONNECT_TIMEOUT_MS,
    );
    if (remote === null) return fail(m(msg("The project did not appear on the Mac.")));
    const draft = useComposerDraftStore.getState().getDraftSession(draftId);
    // The send that follows reads the Mac's project, so the move renders before it resumes. A
    // draft that cannot move, such as one holding pasted secrets, is sent on this device.
    flushSync(() => {
      if (!moveDraftToProject(draftId, remote)) return;
      useComposerDraftStore.getState().setDraftThreadContext(draftId, {
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
        ...(draft?.workspaceExplicit
          ? {}
          : {
              envMode: "worktree",
              workspaceExplicit: true,
              branch: job.branch,
              worktreePath: null,
            }),
      });
    });
    return true;
  };

  return useStableCallback((): Promise<boolean> | null => {
    const { holderEnvironmentId, status, connectEmail } = useRevylMacClientStore.getState();
    if (!enabled || !status?.account || !connectEmail || holderEnvironmentId === null) return null;
    const { environmentId, draftId, activeProject } = input;
    const mac = status.computers.find((computer) => computer.environmentId === environmentId);
    if (mac !== undefined) {
      if (isConnected(environmentId)) return null;
      return runJob(
        { workspaceRoot: null, title: null, computerId: mac.computerId, connectEmail },
        holderEnvironmentId,
      ).then((job) => job !== false && waitForConnection(environmentId));
    }
    if (
      draftId === null ||
      input.isServerThread ||
      environmentId !== holderEnvironmentId ||
      activeProject === null ||
      input.activeProjectIsScratch ||
      !input.isGitRepo
    ) {
      return null;
    }
    return bringProjectToMac(draftId, activeProject, holderEnvironmentId, connectEmail);
  });
}

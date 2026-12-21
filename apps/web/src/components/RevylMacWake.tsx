import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RevylMacComputer } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { isRevylMacJobActive, revylMacCommands, useRevylMacClientStore } from "../state/revylMac";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "./ui/button";
import { Spinner } from "./ui/spinner";
import { toastManager } from "./ui/toast";

// A Mac that went back to sleep while still on screen is woken again, but not in a tight loop.
const AUTO_WAKE_AGAIN_AFTER_MS = 5 * 60_000;
const autoWakeStartedAt = new Map<string, number>();

/** The Revyl Mac this client set up as `environmentId`, or null for any other environment. */
export function useRevylMacForEnvironment(
  environmentId: EnvironmentId | null,
): RevylMacComputer | null {
  return useRevylMacClientStore(
    (state) =>
      (environmentId !== null &&
        state.status?.computers.find((computer) => computer.environmentId === environmentId)) ||
      null,
  );
}

/**
 * Wakes a Revyl Mac that is needed on screen, through the server's background job, and shows
 * that it is waking. Offers a Wake button only when waking on its own failed.
 */
export function RevylMacWaker(props: {
  readonly computer: RevylMacComputer;
  readonly size?: "xs" | "sm";
  readonly variant?: "default" | "outline" | "ghost";
}) {
  const gt = useGT();
  const m = useMessages();
  const ensure = useAtomCommand(revylMacCommands.ensure, { reportFailure: false });
  const act = useAtomCommand(revylMacCommands.act, { reportFailure: false });
  const { computerId } = props.computer;
  const job = useRevylMacClientStore(
    (state) =>
      state.status?.jobs.find(
        (candidate) => candidate.computerId === computerId && candidate.workspaceRoot === null,
      ) ?? null,
  );
  const [requestFailed, setRequestFailed] = useState(false);
  const waking = job !== null && isRevylMacJobActive(job);
  const failed = requestFailed || job?.phase === "failed";

  const wake = useStableCallback(async (reportFailure: boolean) => {
    const { holderEnvironmentId, connectEmail } = useRevylMacClientStore.getState();
    if (holderEnvironmentId === null) return;
    setRequestFailed(false);
    const result = connectEmail
      ? await ensure({
          environmentId: holderEnvironmentId,
          input: { workspaceRoot: null, title: null, computerId, connectEmail },
        })
      : await act({ environmentId: holderEnvironmentId, input: { computerId, action: "wake" } });
    if (result._tag !== "Success") {
      setRequestFailed(true);
      if (reportFailure) {
        toastManager.add({
          type: "error",
          title: gt`Could not wake the Mac`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        });
      }
      return;
    }
    useRevylMacClientStore.setState({ status: result.value });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wakes the Mac once it is needed on screen
  useEffect(() => {
    if (waking) return;
    const startedAt = autoWakeStartedAt.get(computerId);
    if (startedAt !== undefined && Date.now() - startedAt < AUTO_WAKE_AGAIN_AFTER_MS) return;
    autoWakeStartedAt.set(computerId, Date.now());
    void wake(false);
  }, [computerId, waking, wake]);

  if (failed && !waking) {
    return (
      <Button
        size={props.size ?? "xs"}
        variant={props.variant ?? "default"}
        onClick={() => void wake(true)}
      >
        <T>Wake</T>
      </Button>
    );
  }
  return (
    <span role="status" className="inline-flex items-center gap-1.5 text-muted-foreground">
      <Spinner className="size-3.5" aria-hidden />
      <T>Waking…</T>
    </span>
  );
}

import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RevylMacComputer } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { isRevylMacJobActive, revylMacCommands, useRevylMacClientStore } from "../state/revylMac";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "./ui/button";
import { Spinner } from "./ui/spinner";
import { toastManager } from "./ui/toast";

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

/** Wakes a sleeping Revyl Mac and reconnects it, through the server's background job. */
export function WakeRevylMacButton(props: {
  readonly computer: RevylMacComputer;
  readonly size?: "xs" | "sm";
  readonly variant?: "default" | "outline" | "ghost";
}) {
  const gt = useGT();
  const m = useMessages();
  const ensure = useAtomCommand(revylMacCommands.ensure, { reportFailure: false });
  const act = useAtomCommand(revylMacCommands.act, { reportFailure: false });
  const { computerId } = props.computer;
  const waking = useRevylMacClientStore(
    (state) =>
      state.status?.jobs.some((job) => job.computerId === computerId && isRevylMacJobActive(job)) ??
      false,
  );
  const wake = async () => {
    const { holderEnvironmentId, connectEmail } = useRevylMacClientStore.getState();
    if (holderEnvironmentId === null) return;
    const result = connectEmail
      ? await ensure({
          environmentId: holderEnvironmentId,
          input: { workspaceRoot: null, title: null, computerId, connectEmail },
        })
      : await act({ environmentId: holderEnvironmentId, input: { computerId, action: "wake" } });
    if (result._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Could not wake the Mac`,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      });
      return;
    }
    useRevylMacClientStore.setState({ status: result.value });
  };
  return (
    <Button
      size={props.size ?? "xs"}
      variant={props.variant ?? "default"}
      disabled={waking}
      onClick={() => void wake()}
    >
      {waking ? <Spinner className="size-3.5" /> : null}
      {waking ? <T>Waking…</T> : <T>Wake</T>}
    </Button>
  );
}

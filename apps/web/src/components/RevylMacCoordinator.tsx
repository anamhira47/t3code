import { useUser } from "@clerk/react";
import { verifiedHostRequestCode } from "@t3tools/client-runtime/relay";
import type { EnvironmentId, RevylMacComputer } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";

import {
  decideManagedRelayHostRequestCommand,
  useManagedRelayHostRequests,
} from "../cloud/managedRelayState";
import { environmentCatalog } from "../connection/catalog";
import { useStableCallback } from "../hooks/useStableCallback";
import { useQuietThreadShells } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import {
  isRevylMacJobActive,
  revylMacCommands,
  revylMacStatus,
  useRevylMacClientStore,
} from "../state/revylMac";
import { useAtomCommand } from "../state/use-atom-command";

// The server starts each Mac run for 30 minutes; a busy Mac is extended before that runs out.
const KEEP_AWAKE_EVERY_MS = 5 * 60_000;
const IDLE_AFTER_MS = 25 * 60_000;

const normalizeCode = (code: string) => code.replace(/[^0-9a-z]/giu, "").toUpperCase();
const hostRequestKey = (want: { readonly environmentId: EnvironmentId; readonly code: string }) =>
  `${want.environmentId}:${normalizeCode(want.code)}`;

/**
 * Keeps this client's Revyl Macs working for it in the background: shares their status with send
 * handlers, approves the T3 Connect requests of Macs this device set up, and keeps a Mac with
 * recent or running work awake so only an idle one sleeps.
 */
export function RevylMacCoordinator() {
  const environmentId = usePrimaryEnvironmentId();
  return environmentId === null ? null : <RevylMacStatusSync environmentId={environmentId} />;
}

function RevylMacStatusSync({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { user } = useUser();
  const query = useEnvironmentQuery(revylMacStatus({ environmentId, input: {} }));
  const status = query.data;
  const connectEmail = user?.primaryEmailAddress?.emailAddress ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the Revyl status into a store send handlers read without subscribing
  useEffect(() => {
    useRevylMacClientStore.setState({ holderEnvironmentId: environmentId, status, connectEmail });
  }, [environmentId, status, connectEmail]);

  const working = status?.jobs.some(isRevylMacJobActive) ?? false;
  const refresh = query.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows a Mac being created, woken or set up
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(refresh, 3_000);
    return () => window.clearInterval(timer);
  }, [working, refresh]);

  const { presentationById } = useEnvironments();
  const retryConnection = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const awake = new Set(
    (status?.computers ?? []).flatMap((computer) =>
      computer.state === "running" ? [computer.computerId] : [],
    ),
  );
  const reconnecting = (status?.jobs ?? [])
    .flatMap((job) =>
      job.phase === "ready" &&
      job.environmentId !== null &&
      job.computerId !== null &&
      awake.has(job.computerId) &&
      presentationById.get(job.environmentId)?.connection.phase !== "connected"
        ? [job.environmentId]
        : [],
    )
    .join(",");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconnects a Mac that just woke, so nobody has to click Reconnect
  useEffect(() => {
    if (reconnecting === "") return;
    const retry = () => {
      for (const id of reconnecting.split(",")) void retryConnection(id as EnvironmentId);
    };
    const timer = window.setInterval(retry, 5_000);
    return () => window.clearInterval(timer);
  }, [reconnecting, retryConnection]);
  const [approved, setApproved] = useState<ReadonlySet<string>>(new Set());
  const expected = (status?.jobs ?? []).flatMap((job) => {
    if (job.environmentId === null || job.hostRequestCode === null) return [];
    const want = { environmentId: job.environmentId, code: job.hostRequestCode };
    return approved.has(hostRequestKey(want)) ||
      presentationById.get(job.environmentId)?.connection.phase === "connected"
      ? []
      : [want];
  });

  return (
    <>
      {expected.length > 0 ? (
        <HostRequestApprover
          expected={expected}
          onApproved={(key) => setApproved((current) => new Set(current).add(key))}
        />
      ) : null}
      {status?.account ? (
        <KeepAwake environmentId={environmentId} computers={status.computers} />
      ) : null}
    </>
  );
}

function HostRequestApprover(props: {
  readonly expected: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly code: string;
  }>;
  readonly onApproved: (key: string) => void;
}) {
  const requests = useManagedRelayHostRequests();
  const decide = useAtomCommand(decideManagedRelayHostRequestCommand, { reportFailure: false });
  const approved = useRef(new Set<string>());
  const { expected, onApproved } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- approves a Revyl Mac's host request once the relay lists it
  useEffect(() => {
    if (!requests.accountId) return;
    const accountId = requests.accountId;
    for (const want of expected) {
      const request = requests.data?.find(
        (candidate) =>
          candidate.environmentId === want.environmentId &&
          candidate.status === "pending" &&
          normalizeCode(verifiedHostRequestCode(candidate) ?? "") === normalizeCode(want.code),
      );
      if (!request || approved.current.has(request.requestId)) continue;
      approved.current.add(request.requestId);
      void decide({ accountId, request, decision: "approve" }).then((result) => {
        if (result._tag === "Success") onApproved(hostRequestKey(want));
        else approved.current.delete(request.requestId);
      });
    }
  }, [expected, requests.accountId, requests.data, decide, onApproved]);

  const refreshRequests = requests.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the relay while a Revyl Mac waits to join
  useEffect(() => {
    const timer = window.setInterval(refreshRequests, 3_000);
    return () => window.clearInterval(timer);
  }, [refreshRequests]);
  return null;
}

function KeepAwake(props: {
  readonly environmentId: EnvironmentId;
  readonly computers: ReadonlyArray<RevylMacComputer>;
}) {
  const shells = useQuietThreadShells(true);
  const keepAwake = useAtomCommand(revylMacCommands.keepAwake, { reportFailure: false });
  const tick = useStableCallback(() => {
    const now = Date.now();
    for (const computer of props.computers) {
      if (computer.state !== "running" || computer.environmentId === null) continue;
      const busy = shells.some(
        (shell) =>
          shell.environmentId === computer.environmentId &&
          ((shell.latestRun !== null && shell.latestRun.completedAt === null) ||
            now - Date.parse(shell.updatedAt) < IDLE_AFTER_MS),
      );
      if (busy) {
        void keepAwake({
          environmentId: props.environmentId,
          input: { computerId: computer.computerId },
        });
      }
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- extends busy Macs on a timer
  useEffect(() => {
    const timer = window.setInterval(tick, KEEP_AWAKE_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [tick]);
  return null;
}

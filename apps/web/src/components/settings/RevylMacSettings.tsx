import { useUser } from "@clerk/react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { verifiedHostRequestCode } from "@t3tools/client-runtime/relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RevylMacAction, RevylMacComputer } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import {
  decideManagedRelayHostRequestCommand,
  useManagedRelayHostRequests,
} from "~/cloud/managedRelayState";
import { useEnvironmentConnected } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { revylMacCommands, revylMacStatus } from "~/state/revylMac";
import { useAtomCommand } from "../../state/use-atom-command";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** How this client joins a Revyl Mac to its T3 Connect account. Null without T3 Connect. */
interface RevylMacConnect {
  readonly email: string | null;
  readonly signIn: () => void;
  readonly expectHostRequest: (request: {
    readonly environmentId: EnvironmentId;
    readonly code: string;
  }) => void;
}

type Phase = "creating" | "waking" | "setting-up" | "stopping" | "deleting";

const normalizeCode = (code: string) => code.replace(/[^0-9a-z]/giu, "").toUpperCase();

/** Approves the host request a Revyl Mac made during set-up, matched by environment and code. */
export function RevylMacSettingsWithConnect(props: { readonly environmentId: EnvironmentId }) {
  const { user } = useUser();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const requests = useManagedRelayHostRequests();
  const decide = useAtomCommand(decideManagedRelayHostRequestCommand, { reportFailure: false });
  const [expected, setExpected] = useState<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly code: string }>
  >([]);
  const approved = useRef(new Set<string>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- approves a Revyl Mac's host request once the relay lists it
  useEffect(() => {
    if (expected.length === 0 || !requests.accountId) return;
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
      void decide({ accountId, request, decision: "approve" });
    }
  }, [expected, requests.accountId, requests.data, decide]);

  const refreshRequests = requests.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the relay while a Revyl Mac waits to join
  useEffect(() => {
    const waiting = expected.length;
    if (waiting === 0) return;
    const timer = window.setInterval(() => {
      if (approved.current.size >= waiting) window.clearInterval(timer);
      else refreshRequests();
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [expected.length, refreshRequests]);

  return (
    <RevylMacSettings
      environmentId={props.environmentId}
      connect={{
        email: user?.primaryEmailAddress?.emailAddress ?? null,
        signIn: openAuthPrompt,
        expectHostRequest: (request) => {
          setExpected((current) => [...current, request]);
          requests.refresh();
        },
      }}
    />
  );
}

export function RevylMacSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly connect: RevylMacConnect | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const { environmentId, connect } = props;
  const query = useEnvironmentQuery(revylMacStatus({ environmentId, input: {} }));
  const signIn = useAtomCommand(revylMacCommands.signIn, { reportFailure: false });
  const signOut = useAtomCommand(revylMacCommands.signOut, { reportFailure: false });
  const create = useAtomCommand(revylMacCommands.create, { reportFailure: false });
  const act = useAtomCommand(revylMacCommands.act, { reportFailure: false });
  const setUp = useAtomCommand(revylMacCommands.setUp, { reportFailure: false });
  const status = query.data;
  const loadError = query.error;
  const [busy, setBusy] = useState<boolean>(false);
  const [phases, setPhases] = useState<Readonly<Record<string, Phase>>>({});
  const [newName, setNewName] = useState("");

  const setPhase = (key: string, phase: Phase | null) =>
    setPhases((current) =>
      Object.fromEntries([
        ...Object.entries(current).filter(([entryKey]) => entryKey !== key),
        ...(phase === null ? [] : [[key, phase] as const]),
      ]),
    );

  const fail = (title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) =>
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
    });

  const run = async (title: string, work: () => Promise<Awaited<ReturnType<typeof signIn>>>) => {
    setBusy(true);
    const result = await work();
    setBusy(false);
    if (result._tag !== "Success") fail(title, result);
    query.refresh();
  };

  const bringUp = async (computer: RevylMacComputer) => {
    const key = computer.computerId;
    if (computer.state !== "running") {
      setPhase(key, "waking");
      const woke = await act({ environmentId, input: { computerId: key, action: "wake" } });
      if (woke._tag !== "Success") {
        setPhase(key, null);
        fail(gt`Could not wake the Mac`, woke);
        return;
      }
      query.refresh();
    }
    if (!connect?.email) {
      setPhase(key, null);
      return;
    }
    setPhase(key, "setting-up");
    const ready = await setUp({
      environmentId,
      input: { computerId: key, connectEmail: connect.email },
    });
    if (ready._tag !== "Success") {
      setPhase(key, null);
      fail(gt`Could not set up T3 Code on the Mac`, ready);
      return;
    }
    if (ready.value.hostRequestCode !== null) {
      connect.expectHostRequest({
        environmentId: ready.value.environmentId,
        code: ready.value.hostRequestCode,
      });
    }
    setPhase(key, null);
    query.refresh();
  };

  const createMac = async () => {
    const name = newName.trim();
    if (!name) return;
    setPhase(name, "creating");
    const created = await create({ environmentId, input: { name } });
    setPhase(name, null);
    if (created._tag !== "Success") {
      fail(gt`Could not create the Mac`, created);
      return;
    }
    query.refresh();
    setNewName("");
    const computer = created.value.computers.find((candidate) => candidate.name === name);
    if (computer) await bringUp(computer);
  };

  const runAction = async (computer: RevylMacComputer, action: Exclude<RevylMacAction, "wake">) => {
    if (action === "delete") {
      const confirmed = await requestConfirmDialog(
        gt`Delete ${{ name: computer.name ?? computer.computerId }} and its disk? Its threads, files and agent sign-ins are lost for good.`,
        { variant: "destructive" },
      );
      if (confirmed !== true) return;
    }
    setPhase(computer.computerId, action === "stop" ? "stopping" : "deleting");
    const result = await act({ environmentId, input: { computerId: computer.computerId, action } });
    setPhase(computer.computerId, null);
    query.refresh();
    if (result._tag !== "Success")
      fail(action === "stop" ? gt`Could not stop the Mac` : gt`Could not delete the Mac`, result);
  };

  const search = searchableSetting("revyl-macs");
  const account = status?.account ?? null;
  const pendingSignIn = status?.signIn ?? null;

  return (
    <SettingsSection
      id={search.id}
      title={gt`Revyl Macs`}
      description={gt`Cloud Macs from your Revyl account that run your agents. Each one joins your environments through T3 Connect and keeps its files, threads and sign-ins when it sleeps.`}
      headerAction={
        account ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void run(gt`Could not sign out`, () => signOut({ environmentId, input: {} }))
            }
          >
            <T>Sign out of Revyl</T>
          </Button>
        ) : null
      }
    >
      {status === null ? (
        <SettingsRow
          title={loadError ? gt`Revyl Macs are unavailable` : gt`Checking your Revyl account…`}
          description={loadError ?? undefined}
          control={loadError ? null : <Spinner className="size-4" />}
        />
      ) : account === null ? (
        <SettingsRow
          title={pendingSignIn ? gt`Approve the sign-in in Revyl` : gt`Connect your Revyl account`}
          description={
            pendingSignIn ? (
              <T>
                Open Revyl, check that it shows <Var>{pendingSignIn.code}</Var>, and approve.
              </T>
            ) : (
              <T>Sign in to Revyl to create and wake Macs from here.</T>
            )
          }
          control={
            pendingSignIn ? (
              <Button
                size="sm"
                render={<a href={pendingSignIn.url} target="_blank" rel="noreferrer" />}
              >
                <T>Open Revyl</T>
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(gt`Could not start the Revyl sign-in`, () =>
                    signIn({ environmentId, input: {} }),
                  )
                }
              >
                {busy ? <Spinner className="size-3.5" /> : null}
                <T>Connect Revyl</T>
              </Button>
            )
          }
        />
      ) : (
        <>
          <SettingsRow
            title={account.email || gt`Revyl account`}
            description={
              connect?.email ? (
                <T>
                  Macs in <Var>{account.organization}</Var>. They join T3 Connect as{" "}
                  <Var>{connect.email}</Var>.
                </T>
              ) : (
                <T>Sign in to T3 Connect so your Revyl Macs can join your environments.</T>
              )
            }
            control={
              connect && !connect.email ? (
                <Button size="sm" onClick={connect.signIn}>
                  <T>Sign in to T3 Connect</T>
                </Button>
              ) : null
            }
          />
          {status.computers.map((computer) => (
            <RevylMacRow
              key={computer.computerId}
              computer={computer}
              phase={phases[computer.computerId] ?? null}
              canSetUp={Boolean(connect?.email)}
              onBringUp={() => void bringUp(computer)}
              onStop={() => void runAction(computer, "stop")}
              onDelete={() => void runAction(computer, "delete")}
            />
          ))}
          <SettingsRow
            title={gt`New Revyl Mac`}
            description={gt`Lowercase letters, digits and dashes. Creating one starts billing in your Revyl organization; it sleeps on its own after 12 hours.`}
            control={
              <div className="flex items-center gap-2">
                <Input
                  className="w-44"
                  size="sm"
                  placeholder="my-mac"
                  value={newName}
                  aria-label={gt`Name`}
                  onChange={(event) => setNewName(event.target.value.toLowerCase())}
                />
                <Button
                  size="sm"
                  disabled={!newName.trim() || phases[newName.trim()] !== undefined}
                  onClick={() => void createMac()}
                >
                  {phases[newName.trim()] ? <Spinner className="size-3.5" /> : null}
                  <T>Create</T>
                </Button>
              </div>
            }
          />
        </>
      )}
    </SettingsSection>
  );
}

function RevylMacRow(props: {
  readonly computer: RevylMacComputer;
  readonly phase: Phase | null;
  readonly canSetUp: boolean;
  readonly onBringUp: () => void;
  readonly onStop: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const { computer, phase } = props;
  const connected = useEnvironmentConnected(computer.environmentId);
  const running = computer.state === "running";
  const stopped = computer.state === "stopped";
  const phaseLabel: Record<Phase, string> = {
    creating: gt`Creating…`,
    waking: gt`Waking…`,
    "setting-up": gt`Installing T3 Code and agents…`,
    stopping: gt`Saving and stopping…`,
    deleting: gt`Deleting…`,
  };
  const state = phase
    ? phaseLabel[phase]
    : running
      ? connected
        ? gt`Running · connected`
        : computer.environmentId
          ? gt`Running · connecting`
          : gt`Running · not set up`
      : stopped
        ? gt`Asleep`
        : computer.state;
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          {computer.name ?? computer.computerId}
          <Badge variant={running ? (connected ? "success" : "info") : "secondary"}>{state}</Badge>
        </span>
      }
      description={
        stopped
          ? gt`Its disk is saved. Wake it to work there again.`
          : running && !computer.environmentId
            ? gt`Set it up to install T3 Code, Claude Code, Codex and Antigravity.`
            : undefined
      }
      control={
        <div className="flex items-center gap-1">
          {phase ? <Spinner className="size-4" /> : null}
          {stopped ? (
            <Button size="sm" disabled={phase !== null} onClick={props.onBringUp}>
              <T>Wake</T>
            </Button>
          ) : null}
          {running && props.canSetUp && !connected ? (
            <Button size="sm" disabled={phase !== null} onClick={props.onBringUp}>
              {computer.environmentId ? <T>Reconnect</T> : <T>Set up</T>}
            </Button>
          ) : null}
          {running ? (
            <Button size="sm" variant="outline" disabled={phase !== null} onClick={props.onStop}>
              <T>Sleep</T>
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" disabled={phase !== null} onClick={props.onDelete}>
            <T>Delete</T>
          </Button>
        </div>
      }
    />
  );
}

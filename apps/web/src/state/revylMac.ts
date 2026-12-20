import {
  WS_METHODS,
  type EnvironmentId,
  type RevylMacJob,
  type RevylMacStatus,
} from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { create } from "zustand";

import { connectionAtomRuntime } from "../connection/runtime";

/** Revyl Mac commands run on the environment that holds the Revyl login, normally this device's. */
export const revylMacStatus = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:revyl-mac:status",
  tag: WS_METHODS.revylMacStatus,
  staleTimeMs: 0,
  idleTtlMs: 60_000,
  refreshIntervalMs: 60_000,
});

export const revylMacCommands = {
  signIn: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web:revyl-mac:sign-in",
    tag: WS_METHODS.revylMacSignIn,
  }),
  signOut: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web:revyl-mac:sign-out",
    tag: WS_METHODS.revylMacSignOut,
  }),
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web:revyl-mac:create",
    tag: WS_METHODS.revylMacCreate,
  }),
  act: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web:revyl-mac:act",
    tag: WS_METHODS.revylMacAct,
  }),
  ensure: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web:revyl-mac:ensure",
    tag: WS_METHODS.revylMacEnsure,
  }),
  keepAwake: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web:revyl-mac:keep-awake",
    tag: WS_METHODS.revylMacKeepAwake,
  }),
};

/** What the Revyl Mac coordinator last saw, for send handlers that read it without rendering. */
export const useRevylMacClientStore = create<{
  readonly holderEnvironmentId: EnvironmentId | null;
  readonly status: RevylMacStatus | null;
  readonly connectEmail: string | null;
}>()(() => ({ holderEnvironmentId: null, status: null, connectEmail: null }));

export const isRevylMacJobActive = (job: RevylMacJob) =>
  job.phase !== "ready" && job.phase !== "failed";

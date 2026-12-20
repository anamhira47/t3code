import { WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

/** Revyl Mac commands run on the environment that holds the Revyl login, normally this device's. */
export const revylMacStatus = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "web:revyl-mac:status",
  tag: WS_METHODS.revylMacStatus,
  staleTimeMs: 0,
  idleTtlMs: 60_000,
  refreshIntervalMs: 15_000,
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
  setUp: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "web:revyl-mac:set-up",
    tag: WS_METHODS.revylMacSetUp,
  }),
};

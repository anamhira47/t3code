import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Revyl Macs: persistent cloud Macs from a Revyl account, run as T3 Code environments. This server
 * drives them with the user's `revyl` CLI login; the T3 server inside each Mac joins the user's
 * T3 Connect account, so every client reaches it like any other environment.
 */
export const RevylMacAccount = Schema.Struct({
  email: Schema.String,
  organization: Schema.String,
});
export type RevylMacAccount = typeof RevylMacAccount.Type;

/** A pending `revyl auth login`: the person opens `url` and approves `code`. */
export const RevylMacSignIn = Schema.Struct({
  url: TrimmedNonEmptyString,
  code: TrimmedNonEmptyString,
  expiresAt: Schema.NullOr(Schema.String),
});
export type RevylMacSignIn = typeof RevylMacSignIn.Type;

export const RevylMacComputer = Schema.Struct({
  computerId: TrimmedNonEmptyString,
  name: Schema.NullOr(Schema.String),
  /** Revyl's persistent computer state, such as `running`, `starting`, `saving` or `stopped`. */
  state: Schema.String,
  createdAt: Schema.String,
  /** The T3 environment inside this Mac, once it has been set up from here. */
  environmentId: Schema.NullOr(EnvironmentId),
});
export type RevylMacComputer = typeof RevylMacComputer.Type;

export const RevylMacStatus = Schema.Struct({
  cliInstalled: Schema.Boolean,
  account: Schema.NullOr(RevylMacAccount),
  signIn: Schema.NullOr(RevylMacSignIn),
  computers: Schema.Array(RevylMacComputer),
});
export type RevylMacStatus = typeof RevylMacStatus.Type;

export const RevylMacCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u)),
});
export type RevylMacCreateInput = typeof RevylMacCreateInput.Type;

export const RevylMacAction = Schema.Literals(["wake", "stop", "delete"]);
export type RevylMacAction = typeof RevylMacAction.Type;

export const RevylMacActInput = Schema.Struct({
  computerId: TrimmedNonEmptyString,
  action: RevylMacAction,
});
export type RevylMacActInput = typeof RevylMacActInput.Type;

export const RevylMacSetUpInput = Schema.Struct({
  computerId: TrimmedNonEmptyString,
  /** The verified email of the client's T3 Connect account; the Mac asks to join it. */
  connectEmail: TrimmedNonEmptyString,
});
export type RevylMacSetUpInput = typeof RevylMacSetUpInput.Type;

export const RevylMacSetUpResult = Schema.Struct({
  environmentId: EnvironmentId,
  /** The code of the Mac's pending T3 Connect host request; null when it is already linked. */
  hostRequestCode: Schema.NullOr(TrimmedNonEmptyString),
});
export type RevylMacSetUpResult = typeof RevylMacSetUpResult.Type;

export class RevylMacError extends Schema.TaggedError<RevylMacError>()("RevylMacError", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Revyl Mac ${this.operation} failed: ${this.detail}`;
  }
}

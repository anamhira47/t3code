import {
  EnvironmentId,
  RevylMacError,
  type RevylMacActInput,
  type RevylMacComputer,
  type RevylMacCreateInput,
  type RevylMacSetUpInput,
  type RevylMacSetUpResult,
  type RevylMacSignIn,
  type RevylMacStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

const T3_LABEL = "t3code=1";
// A run saves its disk and stops at the end of its lifetime; the app wakes it again.
const RUN_LIFETIME = "12h";
const RESULT_MARKER = "T3_REVYL_RESULT ";

// Runs as the Mac's `computer` user through `revyl computer exec`. Exec gives commands a workspace
// HOME, so the script names the real one: launchd starts the service from there at every boot.
const GUEST_SETUP_SCRIPT = String.raw`set -euo pipefail
export HOME=/Users/computer
cd "$HOME"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if command -v t3 >/dev/null; then t3 update --yes >/dev/null 2>&1 || true; else curl -fsSL https://t3.codes/install.sh | sh; fi
command -v claude >/dev/null || curl -fsSL https://claude.ai/install.sh | bash
command -v codex >/dev/null || curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh
command -v agy >/dev/null || curl -fsSL https://antigravity.google/cli/install.sh | bash
hash -r
git config --global user.name >/dev/null || git config --global user.name "$T3_ENV_NAME"
git config --global user.email >/dev/null || git config --global user.email "$T3_ENV_NAME@users.noreply.github.com"
t3 service install
t3 environment name "$T3_ENV_NAME"
mkdir -p "$HOME/projects"
connect=null
if ! t3 connect status --json | tr -d ' \n' | grep -q '"linked":true'; then
  connect=$(t3 connect --for "$T3_CONNECT_FOR" --json | tr -d '\n')
fi
printf '${RESULT_MARKER}{"environmentId":"%s","connect":%s}\n' "$(cat "$HOME/.t3/userdata/environment-id")" "$connect"
`;

const AuthStatusJson = Schema.Struct({
  authenticated: Schema.Boolean,
  email: Schema.optional(Schema.NullOr(Schema.String)),
  org_name: Schema.optional(Schema.NullOr(Schema.String)),
});
const LoginJson = Schema.Struct({
  status: Schema.String,
  approval_url: Schema.optional(Schema.String),
  user_code: Schema.optional(Schema.String),
  expires_at: Schema.optional(Schema.NullOr(Schema.String)),
});
const PersistentListJson = Schema.Struct({
  computers: Schema.Array(
    Schema.Struct({
      computer_id: Schema.String,
      name: Schema.NullOr(Schema.String),
      state: Schema.String,
      created_at: Schema.String,
    }),
  ),
});
const SetUpResultJson = Schema.Struct({
  environmentId: EnvironmentId,
  connect: Schema.NullOr(Schema.Struct({ code: Schema.NullOr(Schema.String) })),
});
const ComputerEnvironments = Schema.Record(Schema.String, EnvironmentId);
const CliError = Schema.Struct({ error: Schema.String });

const decodeAuthStatus = Schema.decodeUnknownOption(Schema.fromJsonString(AuthStatusJson));
const decodeLogin = Schema.decodeUnknownOption(Schema.fromJsonString(LoginJson));
const decodePersistentList = Schema.decodeUnknownOption(Schema.fromJsonString(PersistentListJson));
const decodeSetUpResult = Schema.decodeUnknownOption(Schema.fromJsonString(SetUpResultJson));
const decodeComputerEnvironments = Schema.decodeUnknownOption(
  Schema.fromJsonString(ComputerEnvironments),
);
const decodeCliError = Schema.decodeUnknownOption(Schema.fromJsonString(CliError));

export class RevylMac extends Context.Service<
  RevylMac,
  {
    readonly status: () => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly signIn: () => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly signOut: () => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly create: (input: RevylMacCreateInput) => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly act: (input: RevylMacActInput) => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly setUp: (
      input: RevylMacSetUpInput,
    ) => Effect.Effect<RevylMacSetUpResult, RevylMacError>;
  }
>()("t3/revylMac/RevylMac") {}

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const mappingPath = path.join(serverConfig.stateDir, "revyl-macs.json");
  const managedCliPath = path.join(homeDirectory, ".revyl", "bin", "revyl");
  const pendingSignIn = yield* Ref.make(false);

  const failure = (operation: string, detail: string) => new RevylMacError({ operation, detail });

  const resolveCli = Effect.gen(function* () {
    if (yield* fileSystem.exists(managedCliPath).pipe(Effect.orElseSucceed(() => false))) {
      return managedCliPath;
    }
    return yield* resolveCommandPath("revyl").pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.orElseSucceed(() => null),
    );
  });

  // With --json the CLI reports a refusal as {"error": ...} on stdout; otherwise on stderr.
  const describeFailure = (output: ProcessRunner.ProcessRunOutput) => {
    const error = decodeCliError(output.stdout.trim());
    if (Option.isSome(error)) return error.value.error;
    const lines = output.stderr.split("\n").filter((line) => line.trim().length > 0);
    return lines.at(-1)?.replace(/^Error:\s*/u, "") ?? "revyl exited with code " + output.code;
  };

  const runRevyl = Effect.fn("RevylMac.runRevyl")(function* (
    operation: string,
    args: ReadonlyArray<string>,
    options: { readonly timeoutMs?: number; readonly allowFailure?: boolean } = {},
  ) {
    const cli = yield* resolveCli;
    if (cli === null) return yield* failure(operation, "The Revyl CLI is not installed.");
    const output = yield* processRunner
      .run({
        command: cli,
        args,
        cwd: homeDirectory,
        timeout: options.timeoutMs ?? 120_000,
        maxOutputBytes: 4 * 1024 * 1024,
        outputMode: "truncate",
      })
      .pipe(Effect.mapError((cause) => failure(operation, cause.message)));
    if (output.code !== 0 && options.allowFailure !== true) {
      return yield* failure(operation, describeFailure(output));
    }
    return output.stdout;
  });

  type Mapping = Readonly<Record<string, EnvironmentId>>;
  const readMapping = fileSystem.readFileString(mappingPath).pipe(
    Effect.map((text): Mapping => Option.getOrElse(decodeComputerEnvironments(text), () => ({}))),
    Effect.orElseSucceed((): Record<string, EnvironmentId> => ({})),
  );
  const writeMapping = (mapping: Record<string, EnvironmentId>) =>
    fileSystem
      .writeFileString(mappingPath, JSON.stringify(mapping, null, 2))
      .pipe(Effect.mapError((cause) => failure("save", cause.message)));

  const listComputers = Effect.gen(function* () {
    const stdout = yield* runRevyl("list", [
      "computer",
      "list",
      "--persistent",
      "--label",
      T3_LABEL,
      "--limit",
      "100",
      "--json",
    ]);
    const list = decodePersistentList(stdout);
    if (Option.isNone(list)) return yield* failure("list", "Unexpected output from the Revyl CLI.");
    const mapping = yield* readMapping;
    return list.value.computers
      .filter((computer) => computer.state !== "deleted")
      .map((computer): RevylMacComputer => ({
        computerId: computer.computer_id,
        name: computer.name,
        state: computer.state,
        createdAt: computer.created_at,
        environmentId: mapping[computer.computer_id] ?? null,
      }));
  });

  const readSignIn = (stdout: string): RevylMacSignIn | null => {
    const login = decodeLogin(stdout);
    if (Option.isNone(login) || login.value.status !== "pending") return null;
    const { approval_url: url, user_code: code, expires_at: expiresAt } = login.value;
    return url && code ? { url, code, expiresAt: expiresAt ?? null } : null;
  };

  const status = Effect.fn("RevylMac.status")(function* () {
    if ((yield* resolveCli) === null) {
      return { cliInstalled: false, account: null, signIn: null, computers: [] };
    }
    // Any revyl command finishes an approved sign-in; --resume also says whether it is still open.
    let signIn: RevylMacSignIn | null = null;
    if (yield* Ref.get(pendingSignIn)) {
      signIn = readSignIn(
        yield* runRevyl("sign-in", ["auth", "login", "--resume", "--no-wait", "--json"], {
          allowFailure: true,
        }),
      );
      if (signIn === null) yield* Ref.set(pendingSignIn, false);
    }
    const auth = decodeAuthStatus(
      yield* runRevyl("status", ["auth", "status", "--json"], { allowFailure: true }),
    );
    if (Option.isNone(auth) || !auth.value.authenticated) {
      return { cliInstalled: true, account: null, signIn, computers: [] };
    }
    return {
      cliInstalled: true,
      account: { email: auth.value.email ?? "", organization: auth.value.org_name ?? "" },
      signIn: null,
      computers: yield* listComputers,
    };
  });

  const installCli = Effect.gen(function* () {
    const output = yield* processRunner
      .run({
        command: "/bin/sh",
        args: ["-c", "curl -fsSL https://revyl.com/install.sh | sh"],
        env: { REVYL_NO_MODIFY_PATH: "1" },
        timeout: 300_000,
        outputMode: "truncate",
      })
      .pipe(Effect.mapError((cause) => failure("install", cause.message)));
    if (output.code !== 0) return yield* failure("install", describeFailure(output));
  });

  const signIn = Effect.fn("RevylMac.signIn")(function* () {
    if ((yield* resolveCli) === null) yield* installCli;
    const current = yield* status();
    if (current.account !== null) return current;
    const pending = readSignIn(
      yield* runRevyl("sign-in", ["auth", "login", "--no-wait", "--json"]),
    );
    if (pending === null) return yield* failure("sign-in", "Revyl did not start a sign-in.");
    yield* Ref.set(pendingSignIn, true);
    return { ...current, signIn: pending };
  });

  const signOut = Effect.fn("RevylMac.signOut")(function* () {
    yield* runRevyl("sign-out", ["auth", "logout"]);
    yield* Ref.set(pendingSignIn, false);
    return yield* status();
  });

  const create = Effect.fn("RevylMac.create")(function* (input: RevylMacCreateInput) {
    yield* runRevyl(
      "create",
      [
        "computer",
        "create",
        "--persistent",
        "--name",
        input.name,
        "--label",
        T3_LABEL,
        "--session-profile",
        "none",
        "--timeout",
        RUN_LIFETIME,
        "--wait",
        "--wait-timeout",
        "20m",
        "--json",
      ],
      { timeoutMs: 21 * 60_000 },
    );
    return yield* status();
  });

  const act = Effect.fn("RevylMac.act")(function* (input: RevylMacActInput) {
    switch (input.action) {
      case "wake":
        yield* runRevyl(
          "wake",
          ["computer", "start", input.computerId, "--timeout", RUN_LIFETIME, "--wait", "--json"],
          { timeoutMs: 21 * 60_000 },
        );
        break;
      case "stop":
        yield* runRevyl("stop", ["computer", "stop", input.computerId, "--wait", "--json"], {
          timeoutMs: 11 * 60_000,
        });
        break;
      case "delete": {
        yield* runRevyl("delete", ["computer", "delete", input.computerId, "--yes", "--json"], {
          timeoutMs: 6 * 60_000,
        });
        const { [input.computerId]: _removed, ...rest } = yield* readMapping;
        yield* writeMapping(rest);
        break;
      }
    }
    return yield* status();
  });

  const setUp = Effect.fn("RevylMac.setUp")(function* (input: RevylMacSetUpInput) {
    const computer = (yield* listComputers).find((c) => c.computerId === input.computerId);
    if (computer === undefined) return yield* failure("set-up", "No such Revyl Mac.");
    const stdout = yield* runRevyl(
      "set-up",
      [
        "computer",
        "exec",
        input.computerId,
        "--no-stream",
        "--timeout",
        "25m",
        "--env",
        "T3_CONNECT_FOR=" + input.connectEmail,
        "--env",
        "T3_ENV_NAME=" + (computer.name ?? "Revyl Mac"),
        "--",
        "/bin/bash",
        "-c",
        GUEST_SETUP_SCRIPT,
      ],
      { timeoutMs: 27 * 60_000 },
    );
    const line = stdout.split("\n").find((candidate) => candidate.startsWith(RESULT_MARKER));
    const result =
      line === undefined ? Option.none() : decodeSetUpResult(line.slice(RESULT_MARKER.length));
    if (Option.isNone(result)) {
      return yield* failure("set-up", "The Mac did not report its T3 environment.");
    }
    yield* writeMapping({
      ...(yield* readMapping),
      [input.computerId]: result.value.environmentId,
    });
    return {
      environmentId: result.value.environmentId,
      hostRequestCode: result.value.connect?.code ?? null,
    };
  });

  return RevylMac.of({ status, signIn, signOut, create, act, setUp });
});

export const layer = Layer.effect(RevylMac, make);

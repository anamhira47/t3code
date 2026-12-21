import {
  EnvironmentId,
  RevylMacError,
  type RevylMacActInput,
  type RevylMacComputer,
  type RevylMacCreateInput,
  type RevylMacEnsureInput,
  type RevylMacJob,
  type RevylMacKeepAwakeInput,
  type RevylMacSignIn,
  type RevylMacStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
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
// A run saves its disk and stops at the end of its lifetime. Clients extend it while the Mac's
// threads are busy, so an idle Mac sleeps this long after its last work; a message wakes it.
const IDLE_LIFETIME = "30m";
const RESULT_MARKER = "T3_REVYL_RESULT ";
const GUEST_PATH =
  "/Users/computer/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

// Packs the checkout without credentials: its current branch as a git bundle, uncommitted changes
// as a binary patch, and untracked files that are not ignored. Ignored files stay behind.
const PACK_PROJECT_SCRIPT = String.raw`set -eu
out="$1"
rm -rf "$out" && mkdir -p "$out/pack"
top=$(git rev-parse --show-toplevel)
cd "$top"
git symbolic-ref -q --short HEAD > "$out/pack/branch" || : > "$out/pack/branch"
git config --get remote.origin.url > "$out/pack/origin" || : > "$out/pack/origin"
if git rev-parse -q --verify HEAD >/dev/null; then
  git bundle create -q "$out/pack/repo.bundle" HEAD
  git diff HEAD --binary > "$out/pack/changes.patch"
fi
git ls-files --others --exclude-standard -z | tar --null -T - -czf "$out/pack/untracked.tgz"
tar -czf "$out/project.tgz" -C "$out/pack" .
rm -rf "$out/pack"
printf '%s' "$top"
`;

// Unpacks a project into ~/projects in the Mac, once, and adds it to the Mac's T3 server. Turns
// on Antigravity, which T3 leaves off by default, unless the Mac's owner already chose.
const UNPACK_PROJECT_SCRIPT = String.raw`set -euo pipefail
export HOME=/Users/computer
export PATH="${GUEST_PATH}"
dest="$HOME/projects/$T3_DIR"
if [ ! -e "$dest/.git" ]; then
  pack=$(mktemp -d)
  tar -xzf "$T3_PACK" -C "$pack"
  branch=$(cat "$pack/branch")
  branch=${"$"}{branch:-main}
  rm -rf "$dest" && mkdir -p "$dest" && cd "$dest"
  git init -q -b "$branch"
  if [ -f "$pack/repo.bundle" ]; then
    git fetch -q "$pack/repo.bundle" HEAD
    git checkout -q -B "$branch" FETCH_HEAD
  fi
  origin=$(cat "$pack/origin")
  if [ -n "$origin" ]; then git remote add origin "$origin"; fi
  if [ -s "$pack/changes.patch" ]; then git apply --binary "$pack/changes.patch"; fi
  tar -xzf "$pack/untracked.tgz"
  rm -rf "$pack"
fi
rm -f "$T3_PACK"
osascript -l JavaScript >/dev/null <<'JXA' || echo "Could not turn on Antigravity on this Mac." >&2
ObjC.import("Foundation");
const file = "/Users/computer/.t3/userdata/settings.json";
const text = $.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null);
const settings = text.isNil() ? {} : JSON.parse(ObjC.unwrap(text));
const instances = settings.providerInstances || {};
const current = instances.antigravity || { driver: "antigravity" };
if (current.enabled === undefined) {
  instances.antigravity = Object.assign({}, current, { enabled: true });
  settings.providerInstances = instances;
  $.NSString.alloc.initWithUTF8String(JSON.stringify(settings, null, 2))
    .writeToFileAtomicallyEncodingError(file, true, $.NSUTF8StringEncoding, null);
}
JXA
root="$dest${"$"}{T3_SUBDIR:+/$T3_SUBDIR}"
if ! out=$(t3 project add "$root" --title "$T3_TITLE" 2>&1); then
  case "$out" in *"already exists"*) ;; *) echo "$out" >&2; exit 1 ;; esac
fi
printf '${RESULT_MARKER}%s\t%s\n' "$root" "$(git -C "$dest" symbolic-ref -q --short HEAD || true)"
`;

// Runs as the Mac's `computer` user through `revyl computer exec`. Exec gives commands a workspace
// HOME, so the script names the real one: launchd starts the service from there at every boot.
const GUEST_SETUP_SCRIPT = String.raw`set -euo pipefail
export HOME=/Users/computer
cd "$HOME"
export PATH="${GUEST_PATH}"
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

// A short stable name for a local folder, for its pack and its copy's folder in the Mac.
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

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
const isRevylMacError = Schema.is(RevylMacError);
const decodeCliError = Schema.decodeUnknownOption(Schema.fromJsonString(CliError));

export class RevylMac extends Context.Service<
  RevylMac,
  {
    readonly status: () => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly signIn: () => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly signOut: () => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly create: (input: RevylMacCreateInput) => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly act: (input: RevylMacActInput) => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly ensure: (input: RevylMacEnsureInput) => Effect.Effect<RevylMacStatus, RevylMacError>;
    readonly keepAwake: (input: RevylMacKeepAwakeInput) => Effect.Effect<void, RevylMacError>;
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
  const jobs = yield* Ref.make<ReadonlyMap<string, RevylMacJob>>(new Map());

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
      return { cliInstalled: false, account: null, signIn: null, computers: [], jobs: [] };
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
      return { cliInstalled: true, account: null, signIn, computers: [], jobs: [] };
    }
    return {
      cliInstalled: true,
      account: { email: auth.value.email ?? "", organization: auth.value.org_name ?? "" },
      signIn: null,
      computers: yield* listComputers,
      jobs: [...(yield* Ref.get(jobs)).values()],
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
        IDLE_LIFETIME,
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
          ["computer", "start", input.computerId, "--timeout", IDLE_LIFETIME, "--wait", "--json"],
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

  const setUp = Effect.fn("RevylMac.setUp")(function* (
    computer: RevylMacComputer,
    connectEmail: string,
  ) {
    const stdout = yield* runRevyl(
      "set-up",
      [
        "computer",
        "exec",
        computer.computerId,
        "--no-stream",
        "--timeout",
        "25m",
        "--env",
        "T3_CONNECT_FOR=" + connectEmail,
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
      [computer.computerId]: result.value.environmentId,
    });
    return {
      environmentId: result.value.environmentId,
      hostRequestCode: result.value.connect?.code ?? null,
    };
  });

  const copyProject = Effect.fn("RevylMac.copyProject")(function* (
    computer: RevylMacComputer,
    workspaceRoot: string,
    title: string,
  ) {
    const key = fnv1a(workspaceRoot);
    const packDir = path.join(serverConfig.stateDir, "revyl-mac-packs", key);
    const packed = yield* processRunner
      .run({
        command: "/bin/sh",
        args: ["-c", PACK_PROJECT_SCRIPT, "pack", packDir],
        cwd: workspaceRoot,
        timeout: 10 * 60_000,
        outputMode: "truncate",
      })
      .pipe(Effect.mapError((cause) => failure("copy", cause.message)));
    if (packed.code !== 0) return yield* failure("copy", describeFailure(packed));
    const top = packed.stdout.trim();
    const subdirectory = path.relative(top, workspaceRoot);
    const remotePack = `t3-packs/${key}.tgz`;
    yield* runRevyl(
      "copy",
      ["computer", "upload", computer.computerId, path.join(packDir, "project.tgz"), remotePack],
      { timeoutMs: 30 * 60_000 },
    ).pipe(Effect.ensuring(fileSystem.remove(packDir, { recursive: true }).pipe(Effect.ignore)));
    const slug = path.basename(top).replace(/[^A-Za-z0-9._-]+/gu, "-") || "project";
    const stdout = yield* runRevyl(
      "copy",
      [
        "computer",
        "exec",
        computer.computerId,
        "--no-stream",
        "--timeout",
        "15m",
        "--env",
        `T3_PACK=/Users/computer/workspace/${remotePack}`,
        "--env",
        `T3_DIR=${slug}-${key.slice(0, 6)}`,
        "--env",
        `T3_SUBDIR=${subdirectory}`,
        "--env",
        `T3_TITLE=${title}`,
        "--",
        "/bin/bash",
        "-c",
        UNPACK_PROJECT_SCRIPT,
      ],
      { timeoutMs: 16 * 60_000 },
    );
    const line = stdout.split("\n").find((candidate) => candidate.startsWith(RESULT_MARKER));
    const [root, branch] = (line?.slice(RESULT_MARKER.length) ?? "").split("\t");
    if (!root) return yield* failure("copy", "The Mac did not report the project.");
    return { remoteWorkspaceRoot: root, branch: branch || null };
  });

  const findComputer = (computerId: string) =>
    listComputers.pipe(
      Effect.flatMap((computers) => {
        const computer = computers.find((candidate) => candidate.computerId === computerId);
        return computer === undefined
          ? Effect.fail(failure("wake", "The Revyl Mac no longer exists."))
          : Effect.succeed(computer);
      }),
    );

  // Waits out a start, save or stop already under way, then wakes a stopped Mac.
  const bringUpComputer = Effect.fn("RevylMac.bringUpComputer")(function* (computerId: string) {
    for (let attempt = 0; attempt < 240; attempt++) {
      const computer = yield* findComputer(computerId);
      if (computer.state === "running") return computer;
      if (computer.state === "stopped") {
        yield* runRevyl(
          "wake",
          ["computer", "start", computerId, "--timeout", IDLE_LIFETIME, "--wait", "--json"],
          { timeoutMs: 21 * 60_000 },
        );
      } else {
        yield* Effect.sleep("5 seconds");
      }
    }
    return yield* failure("wake", "The Revyl Mac did not start.");
  });

  // This account's T3 Mac: one already set up here, else the one named for the account.
  const pickComputer = Effect.fn("RevylMac.pickComputer")(function* (name: string) {
    const computers = yield* listComputers;
    const setUpHere = computers.filter((computer) => computer.environmentId !== null);
    return (
      setUpHere.find((computer) => computer.state === "running") ??
      setUpHere[0] ??
      computers.find((computer) => computer.name === name) ??
      null
    );
  });

  const runJob = Effect.fn("RevylMac.runJob")(function* (key: string, input: RevylMacEnsureInput) {
    const update = (patch: Partial<RevylMacJob>) =>
      Ref.update(jobs, (current) => {
        const job = current.get(key);
        return job === undefined ? current : new Map(current).set(key, { ...job, ...patch });
      });
    const auth = decodeAuthStatus(
      yield* runRevyl("status", ["auth", "status", "--json"], { allowFailure: true }),
    );
    if (Option.isNone(auth) || !auth.value.authenticated) {
      return yield* failure("start", "Connect your Revyl account first.");
    }
    const handle = (auth.value.email ?? "").split("@")[0] ?? "";
    const name = `t3-${handle.toLowerCase().replace(/[^a-z0-9-]+/gu, "-") || "mac"}`.slice(0, 63);
    let computer =
      input.computerId === null ? yield* pickComputer(name) : yield* findComputer(input.computerId);
    if (computer === null) {
      yield* update({ phase: "creating" });
      yield* create({ name });
      computer = yield* pickComputer(name);
      if (computer === null) return yield* failure("create", "Revyl did not create the Mac.");
    }
    yield* update({ computerId: computer.computerId, environmentId: computer.environmentId });
    if (computer.state !== "running") {
      yield* update({ phase: "waking" });
      computer = yield* bringUpComputer(computer.computerId);
    }
    if (computer.environmentId === null) {
      yield* update({ phase: "setting-up" });
      const ready = yield* setUp(computer, input.connectEmail);
      computer = { ...computer, environmentId: ready.environmentId };
      yield* update({
        environmentId: ready.environmentId,
        hostRequestCode: ready.hostRequestCode,
      });
    }
    if (input.workspaceRoot !== null) {
      yield* update({ phase: "copying" });
      const copied = yield* copyProject(
        computer,
        input.workspaceRoot,
        input.title ?? path.basename(input.workspaceRoot),
      );
      yield* update(copied);
    }
    yield* update({ phase: "ready" });
  });

  const ensure = Effect.fn("RevylMac.ensure")(function* (input: RevylMacEnsureInput) {
    const key = input.workspaceRoot ?? `mac:${input.computerId ?? ""}`;
    const started = yield* Ref.modify(jobs, (current) => {
      const job = current.get(key);
      if (job !== undefined && job.phase !== "failed" && job.phase !== "ready") {
        return [false, current] as const;
      }
      const next: RevylMacJob = {
        workspaceRoot: input.workspaceRoot,
        computerId: input.computerId,
        phase: "waking",
        error: null,
        environmentId: null,
        remoteWorkspaceRoot: null,
        branch: null,
        hostRequestCode: job?.hostRequestCode ?? null,
      };
      return [true, new Map(current).set(key, next)] as const;
    });
    if (started) {
      yield* runJob(key, input).pipe(
        Effect.catchCause((cause) =>
          Ref.update(jobs, (current) => {
            const job = current.get(key);
            const error = Cause.squash(cause);
            const detail = isRevylMacError(error)
              ? error.detail
              : error instanceof Error
                ? error.message
                : "Unexpected error.";
            return job === undefined
              ? current
              : new Map(current).set(key, { ...job, phase: "failed", error: detail });
          }),
        ),
        Effect.forkDetach,
      );
    }
    return yield* status();
  });

  const keepAwake = Effect.fn("RevylMac.keepAwake")(function* (input: RevylMacKeepAwakeInput) {
    yield* runRevyl("keep-awake", [
      "computer",
      "extend",
      input.computerId,
      "--timeout",
      IDLE_LIFETIME,
      "--json",
    ]);
  });

  return RevylMac.of({ status, signIn, signOut, create, act, ensure, keepAwake });
});

export const layer = Layer.effect(RevylMac, make);

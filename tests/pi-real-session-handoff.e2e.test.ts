import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const RUN_PI_E2E = process.env.RALPH_WORKS_PI_E2E === "1";
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;]*m`,
  "g",
);

interface PiRpcClientOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  version?: string;
}

interface RpcCommand {
  type: string;
  [key: string]: unknown;
}

interface RpcEvent {
  type?: string;
  id?: string;
  success?: boolean;
  error?: string;
  command?: string;
  data?: unknown;
  method?: string;
  statusKey?: string;
  statusText?: string;
  widgetKey?: string;
  widgetLines?: string[];
  steering?: unknown;
  followUp?: unknown;
  [key: string]: unknown;
}

interface PendingRpc {
  commandType: string;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timer: NodeJS.Timeout;
}

interface PiStateSnapshot {
  sessionFile?: string;
  [key: string]: unknown;
}

interface ProviderLogEntry {
  sawHandoffCommand?: boolean;
  sawRedTeamPrompt?: boolean;
  sawTddPrompt?: boolean;
  sawTaskCreationPrompt?: boolean;
  responseText?: string;
  [key: string]: unknown;
}

interface RalphWorksStateSnapshot {
  currentPhase?: string;
  phaseStatus?: string;
  sessionHandoffEvents?: {
    boundary?: string;
    sourcePhase?: string;
    targetPhase?: string;
    taskId?: string;
  }[];
  tddCompletedTasks?: number;
  implementationStatus?: { completedTaskIds?: string[] };
  [key: string]: unknown;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

class PiRpcClient {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  events: RpcEvent[];
  pending: Map<string, PendingRpc>;
  rawStdout: string;
  stderr: string;
  stdoutBuffer: string;
  nextId: number;
  spawnError: Error | undefined;
  exitCode: number | null | undefined;
  exitSignal: NodeJS.Signals | null | undefined;
  process: ChildProcessWithoutNullStreams | undefined;
  version: string | undefined;

  constructor({ command, args, cwd, env, version }: PiRpcClientOptions) {
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.events = [];
    this.pending = new Map();
    this.rawStdout = "";
    this.stderr = "";
    this.stdoutBuffer = "";
    this.nextId = 0;
    this.spawnError = undefined;
    this.exitCode = undefined;
    this.exitSignal = undefined;
    this.version = version;
  }

  async start(): Promise<PiStateSnapshot> {
    this.process = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.process.stdout.on("data", (chunk: Buffer) => {
      this.handleStdout(chunk.toString("utf8"));
    });
    this.process.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    this.process.once("error", (error: Error) => {
      this.spawnError = error;
      this.rejectPending(error);
    });
    this.process.once("exit", (code, signal) => {
      this.exitCode = code;
      this.exitSignal = signal;
      this.rejectPending(
        new Error(
          `Pi RPC process exited before responding (code ${String(code)}, signal ${String(signal)}).`,
        ),
      );
    });

    try {
      return await this.getState(5_000);
    } catch (error) {
      throw new Error(
        this.formatDiagnostics(
          "Pi RPC startup preflight failed before RalphWorks workflow assertions.",
          error,
        ),
      );
    }
  }

  async stop(): Promise<void> {
    if (!this.process || this.process.exitCode !== null) {
      return;
    }

    const child = this.process;
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 1000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  handleStdout(chunk: string): void {
    this.rawStdout += chunk;
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf("\n");

    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      this.handleLine(line.endsWith("\r") ? line.slice(0, -1) : line);
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  handleLine(line: string): void {
    if (!line.trim()) {
      return;
    }

    let message: RpcEvent;
    try {
      message = JSON.parse(line) as RpcEvent;
    } catch {
      this.stderr += `\n[non-json stdout] ${line}`;
      return;
    }

    if (
      message.type === "response" &&
      message.id &&
      this.pending.has(message.id)
    ) {
      const pending = this.pending.get(message.id);
      assert.ok(pending, `expected pending RPC ${message.id}`);
      const { resolve, reject, timer } = pending;
      clearTimeout(timer);
      this.pending.delete(message.id);
      if (message.success === false) {
        reject(new Error(message.error ?? `RPC ${message.command} failed`));
      } else {
        resolve(message.data);
      }
      return;
    }

    this.events.push(message);
  }

  send<T = unknown>(command: RpcCommand, timeoutMs = 30_000): Promise<T> {
    if (!this.process?.stdin || this.process.exitCode !== null) {
      throw new Error(
        this.formatDiagnostics(
          `Pi RPC process is not running for RPC ${command.type}.`,
        ),
      );
    }
    if (this.spawnError) {
      throw new Error(
        this.formatDiagnostics(
          `Pi RPC process failed before RPC ${command.type}.`,
          this.spawnError,
        ),
      );
    }

    const child = this.process;
    const id = `test-${++this.nextId}`;
    const message = { ...command, id };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            this.formatDiagnostics(
              `Timed out waiting for RPC ${command.type} response.`,
            ),
          ),
        );
      }, timeoutMs);

      this.pending.set(id, {
        commandType: command.type,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new Error(
            this.formatDiagnostics(
              `Failed to write RPC ${command.type} request to Pi.`,
              error,
            ),
          ),
        );
      }
    });
  }

  getState(timeoutMs?: number): Promise<PiStateSnapshot> {
    return this.send<PiStateSnapshot>({ type: "get_state" }, timeoutMs);
  }

  formatDiagnostics(message: string, cause?: unknown): string {
    const pendingCommands = [...this.pending.values()].map(
      (pending) => pending.commandType,
    );
    const exitStatus =
      this.exitCode === undefined && this.exitSignal === undefined
        ? "running or not yet reported"
        : `code ${String(this.exitCode)}, signal ${String(this.exitSignal)}`;

    return [
      message,
      cause ? `cause: ${shortErrorMessage(cause)}` : undefined,
      `command: ${this.command}`,
      `args: ${JSON.stringify(this.args)}`,
      this.version ? `pi version: ${this.version}` : undefined,
      `cwd: ${this.cwd}`,
      `exit: ${exitStatus}`,
      pendingCommands.length
        ? `pending RPC commands: ${pendingCommands.join(", ")}`
        : undefined,
      `stderr:\n${this.stderr || "(empty)"}`,
      `stdout:\n${this.rawStdout || "(empty)"}`,
      `recent events:\n${JSON.stringify(summarizeEvents(this.events), null, 2)}`,
    ]
      .filter((line) => line !== undefined)
      .join("\n\n");
  }
}

async function readProviderLog(logFile: string): Promise<ProviderLogEntry[]> {
  try {
    const text = await readFile(logFile, "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ProviderLogEntry);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
}

async function listSessionFiles(sessionDir: string): Promise<string[]> {
  const entries = await readdir(sessionDir, { recursive: true });
  return entries
    .filter((entry) => entry.endsWith(".jsonl"))
    .map((entry) => path.join(sessionDir, entry));
}

async function readSessionHeader(
  sessionFile: string,
): Promise<Record<string, unknown>> {
  const text = await readFile(sessionFile, "utf8");
  return JSON.parse(text.split("\n")[0] ?? "{}") as Record<string, unknown>;
}

async function readLatestRalphWorksState(
  sessionFile: string,
): Promise<RalphWorksStateSnapshot | undefined> {
  let text: string;
  try {
    text = await readFile(sessionFile, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RpcEvent)
    .filter(
      (entry) =>
        entry.type === "custom" && entry.customType === "ralph-works-state",
    )
    .at(-1)?.data as RalphWorksStateSnapshot | undefined;
}

async function findRalphWorksState(
  sessionDir: string,
  predicate: (workflowState: RalphWorksStateSnapshot) => boolean,
): Promise<
  { sessionFile: string; workflowState: RalphWorksStateSnapshot } | undefined
> {
  const sessionFiles = await listSessionFiles(sessionDir);
  for (const sessionFile of sessionFiles.reverse()) {
    const workflowState = await readLatestRalphWorksState(sessionFile);
    if (workflowState && predicate(workflowState)) {
      return { sessionFile, workflowState };
    }
  }
  return undefined;
}

async function waitForObservation<T extends object>(
  fn: () => T | Promise<T>,
  { timeoutMs = 8_000 }: { timeoutMs?: number } = {},
): Promise<T & { timedOut?: boolean }> {
  const startedAt = Date.now();
  let latest: T | undefined;

  while (Date.now() - startedAt < timeoutMs) {
    latest = await fn();
    if ((latest as { done?: unknown }).done) {
      return latest;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }

  return {
    ...(latest ?? ({} as T)),
    timedOut: true,
  };
}

function summarizeEvent(event: RpcEvent): Record<string, unknown> {
  if (event.type === "extension_ui_request") {
    return {
      type: event.type,
      method: event.method,
      statusKey: event.statusKey,
      statusText: event.statusText,
      widgetKey: event.widgetKey,
      widgetLines: event.widgetLines?.map((line) =>
        line.replace(ANSI_ESCAPE_PATTERN, ""),
      ),
    };
  }

  if (event.type === "queue_update") {
    return {
      type: event.type,
      steering: event.steering,
      followUp: event.followUp,
    };
  }

  return { type: event.type };
}

function summarizeEvents(events: RpcEvent[]): Record<string, unknown>[] {
  return events.slice(-30).map(summarizeEvent);
}

function pathIsExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveCommandPath(command: string): string {
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    assert.ok(pathIsExecutable(command), `${command} is not executable`);
    return command;
  }

  const matches = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((directory) => path.join(directory, command))
    .filter(pathIsExecutable);
  assert.ok(matches.length > 0, `Unable to locate ${command} on PATH`);
  return matches[0];
}

function shortErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n\ncommand:")[0] ?? message;
}

function readPackageVersionNearCommand(command: string): string | undefined {
  try {
    let directory = path.dirname(realpathSync(command));
    for (let depth = 0; depth < 6; depth += 1) {
      const packageJsonPath = path.join(directory, "package.json");
      if (existsSync(packageJsonPath)) {
        const parsed = JSON.parse(
          readFileSync(packageJsonPath, "utf8"),
        ) as Record<string, unknown>;
        if (typeof parsed.version === "string" && parsed.version) {
          return `${parsed.version} (package metadata)`;
        }
      }
      const parent = path.dirname(directory);
      if (parent === directory) {
        return undefined;
      }
      directory = parent;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function readCommandVersion(command: string, env: NodeJS.ProcessEnv): string {
  const errors: string[] = [];

  for (const candidateEnv of [env, process.env]) {
    const result = spawnSync(command, ["--version"], {
      encoding: "utf8",
      env: candidateEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    if (result.error) {
      errors.push(result.error.message);
    } else if (output) {
      return output;
    } else {
      errors.push(`empty output with exit code ${String(result.status)}`);
    }
  }

  const packageVersion = readPackageVersionNearCommand(command);
  if (packageVersion) {
    return packageVersion;
  }

  return `unavailable: ${errors.join("; ")}`;
}

function buildPiRpcArgs(sessionDir: string): string[] {
  return [
    "--mode",
    "rpc",
    "--offline",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--session-dir",
    sessionDir,
    "--extension",
    path.join(__dirname, "fixtures", "scripted-pi-provider.ts"),
    "--extension",
    path.join(REPO_ROOT, "index.ts"),
    "--model",
    "ralph-e2e/scripted",
  ];
}

function createPiE2eEnvironment({
  tempDir,
  agentDir,
  sessionDir,
  providerLog,
  scenario,
}: {
  tempDir: string;
  agentDir: string;
  sessionDir: string;
  providerLog: string;
  scenario?: string;
}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: tempDir,
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: sessionDir,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    RALPH_E2E_PROVIDER_LOG: providerLog,
    ...(scenario ? { RALPH_E2E_SCENARIO: scenario } : {}),
  };
}

function createPiRpcClient({
  workspaceDir,
  sessionDir,
  env,
}: {
  workspaceDir: string;
  sessionDir: string;
  env: NodeJS.ProcessEnv;
}): PiRpcClient {
  const command = resolveCommandPath(process.env.RALPH_WORKS_PI_BIN ?? "pi");
  return new PiRpcClient({
    command,
    args: buildPiRpcArgs(sessionDir),
    cwd: workspaceDir,
    env,
    version: readCommandVersion(command, env),
  });
}

test("real Pi creates a replacement session for marker-driven phase handoff", {
  skip: RUN_PI_E2E ? false : "set RALPH_WORKS_PI_E2E=1 to run real Pi E2E",
}, async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), "ralph-pi-e2e-"));
  const workspaceDir = path.join(tempDir, "workspace");
  const agentDir = path.join(tempDir, "agent");
  const sessionDir = path.join(tempDir, "sessions");
  const providerLog = path.join(tempDir, "provider-log.jsonl");
  let client: PiRpcClient | undefined;

  try {
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    const env = createPiE2eEnvironment({
      tempDir,
      agentDir,
      sessionDir,
      providerLog,
    });
    const activeClient = createPiRpcClient({ workspaceDir, sessionDir, env });
    client = activeClient;
    const initialState = await activeClient.start();
    assert.ok(initialState.sessionFile, "expected initial Pi session file");

    await activeClient.send({
      type: "prompt",
      message: "/ralph-works start hello-world Build a hello world example.",
    });

    const observation = await waitForObservation(async () => {
      const [providerCalls, currentState] = await Promise.all([
        readProviderLog(providerLog),
        activeClient.getState(),
      ]);
      const sawHandoffAsModelPrompt = providerCalls.some(
        (entry) => entry.sawHandoffCommand,
      );
      const sawRedTeamPrompt = providerCalls.some(
        (entry) => entry.sawRedTeamPrompt,
      );
      const sessionChanged =
        currentState.sessionFile &&
        currentState.sessionFile !== initialState.sessionFile;

      return {
        done: sawHandoffAsModelPrompt || (sawRedTeamPrompt && sessionChanged),
        providerCalls,
        currentState,
        sawHandoffAsModelPrompt,
        sawRedTeamPrompt,
        sessionChanged,
      };
    });

    assert.equal(
      observation.timedOut,
      undefined,
      [
        "Timed out waiting for a real Pi session handoff.",
        `stderr:\n${activeClient.stderr}`,
        `provider calls:\n${JSON.stringify(observation.providerCalls ?? [], null, 2)}`,
        `recent events:\n${JSON.stringify(summarizeEvents(activeClient.events), null, 2)}`,
      ].join("\n\n"),
    );
    assert.equal(
      observation.sawHandoffAsModelPrompt,
      false,
      "the internal /ralph-works handoff command reached the model instead of executing as a Pi extension command",
    );
    assert.equal(
      observation.sessionChanged,
      true,
      "expected ctx.newSession to replace the active Pi session between generate_spec and red_team",
    );
    assert.equal(
      observation.sawRedTeamPrompt,
      true,
      "expected the red_team phase prompt to launch in the replacement session",
    );

    const sessionFiles = await listSessionFiles(sessionDir);
    assert.ok(
      sessionFiles.length >= 2,
      `expected at least two persisted Pi sessions, found ${sessionFiles.length}`,
    );

    assert.ok(observation.currentState.sessionFile);
    const replacementHeader = await readSessionHeader(
      observation.currentState.sessionFile,
    );
    assert.equal(
      replacementHeader.parentSession,
      initialState.sessionFile,
      "replacement session should record the source session as parentSession",
    );
  } finally {
    await client?.stop();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("real Pi creates a replacement session after a TDD task marker", {
  skip: RUN_PI_E2E ? false : "set RALPH_WORKS_PI_E2E=1 to run real Pi E2E",
}, async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), "ralph-pi-e2e-"));
  const workspaceDir = path.join(tempDir, "workspace");
  const agentDir = path.join(tempDir, "agent");
  const sessionDir = path.join(tempDir, "sessions");
  const providerLog = path.join(tempDir, "provider-log.jsonl");
  let client: PiRpcClient | undefined;

  try {
    await mkdir(path.join(workspaceDir, "docs"), { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(workspaceDir, "docs", "hello-world-task-list.md"),
      [
        "- [ ] T001 P0 Build first increment",
        "- [ ] T002 P1 Build second increment",
        "",
      ].join("\n"),
      "utf8",
    );
    const env = createPiE2eEnvironment({
      tempDir,
      agentDir,
      sessionDir,
      providerLog,
      scenario: "tdd-handoff",
    });
    const activeClient = createPiRpcClient({ workspaceDir, sessionDir, env });
    client = activeClient;
    await activeClient.start();

    await activeClient.send({
      type: "prompt",
      message: "/ralph-works start hello-world Build a hello world example.",
    });

    const approvalObservation = await waitForObservation(async () => {
      const [providerCalls, currentState] = await Promise.all([
        readProviderLog(providerLog),
        activeClient.getState(),
      ]);
      const sawWaitingForApproval = activeClient.events.some(
        (event) =>
          event.type === "extension_ui_request" &&
          event.method === "setWidget" &&
          event.widgetLines?.some((line) => line.includes("WAITING")),
      );

      return {
        done: sawWaitingForApproval,
        providerCalls,
        currentState,
        sawWaitingForApproval,
      };
    });

    assert.equal(
      approvalObservation.timedOut,
      undefined,
      [
        "Timed out waiting for harden approval before TDD handoff.",
        `stderr:\n${activeClient.stderr}`,
        `provider calls:\n${JSON.stringify(approvalObservation.providerCalls ?? [], null, 2)}`,
        `recent events:\n${JSON.stringify(summarizeEvents(activeClient.events), null, 2)}`,
      ].join("\n\n"),
    );

    const approvalSessionFile = approvalObservation.currentState.sessionFile;
    await activeClient.send({
      type: "prompt",
      message: "/ralph-works approve",
    });

    const tddObservation = await waitForObservation(
      async () => {
        const [providerCalls, currentState] = await Promise.all([
          readProviderLog(providerLog),
          activeClient.getState(),
        ]);
        const matchedState = await findRalphWorksState(
          sessionDir,
          (workflowState) =>
            workflowState.currentPhase === "tdd_implement" &&
            workflowState.phaseStatus === "executing" &&
            workflowState.implementationStatus?.completedTaskIds?.includes(
              "T001",
            ) === true,
        );
        const tddPromptCalls = providerCalls.filter(
          (entry) => entry.sawTddPrompt,
        );

        return {
          done: tddPromptCalls.length >= 2 && Boolean(matchedState),
          providerCalls,
          currentState,
          workflowState: matchedState?.workflowState,
          workflowSessionFile: matchedState?.sessionFile,
          tddPromptCalls,
        };
      },
      { timeoutMs: 12_000 },
    );

    assert.equal(
      tddObservation.timedOut,
      undefined,
      [
        "Timed out waiting for TDD task handoff into a fresh session.",
        `stderr:\n${activeClient.stderr}`,
        `provider calls:\n${JSON.stringify(tddObservation.providerCalls ?? [], null, 2)}`,
        `recent events:\n${JSON.stringify(summarizeEvents(activeClient.events), null, 2)}`,
      ].join("\n\n"),
    );
    assert.equal(
      tddObservation.providerCalls.some((entry) => entry.sawHandoffCommand),
      false,
      "an internal /ralph-works handoff command reached the model during TDD",
    );
    assert.notEqual(
      tddObservation.workflowSessionFile,
      approvalSessionFile,
      "expected TDD task completion to move into a later replacement session",
    );
    assert.ok(tddObservation.workflowState?.sessionHandoffEvents);
    assert.equal(
      tddObservation.workflowState.sessionHandoffEvents.some(
        (event) =>
          event.boundary === "task" &&
          event.taskId === "T001" &&
          event.sourcePhase === "tdd_implement" &&
          event.targetPhase === "tdd_implement",
      ),
      true,
      "expected a completed task handoff event for T001",
    );

    const sessionFiles = await listSessionFiles(sessionDir);
    assert.ok(
      sessionFiles.length >= 6,
      `expected several replacement Pi sessions through TDD, found ${sessionFiles.length}`,
    );
  } finally {
    await client?.stop();
    await rm(tempDir, { recursive: true, force: true });
  }
});

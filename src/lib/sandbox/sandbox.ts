import { inspect } from "node:util";
import {
  DeepInfraClient,
  RequestSpec,
  defaultClient,
  parseJsonBody,
} from "@/lib/http";
import {
  APIConnectionError,
  APIStatusError,
  NotFoundError,
  SandboxError,
  SandboxFailedError,
  SandboxTimeoutError,
} from "@/lib/errors";
import {
  SandboxInfo,
  SandboxNetwork,
  SandboxState,
  parseSandboxInfo,
  parseSandboxNetwork,
} from "@/lib/sandbox/sandbox-info";
import { SandboxPlan, parseSandboxPlan } from "@/lib/sandbox/sandbox-plan";
import { ExecResult } from "@/lib/sandbox/exec-result";
import {
  ExecOptions,
  WaitOptions,
  CreateOptions,
  NetworkRule,
  SetNetworkOptions,
} from "@/lib/sandbox/sandbox-options";
import {
  ExecEvent,
  foldExecEvents,
  iterNdjson,
  toExecEvents,
} from "@/lib/sandbox/streaming";
import { Duration, parseDuration } from "@/lib/sandbox/duration";
import { tagsMatch } from "@/lib/sandbox/tags";
import { SANDBOXES, idPath } from "@/lib/sandbox/paths";
import { SandboxFS } from "@/lib/sandbox/sandbox-fs";
import { backoffDelays, sleep } from "@/lib/utils/backoff";

const DEFAULT_WAIT_TIMEOUT = 300;
// Outlasts the server, which fails a custom image still starting after 600 to 660 s.
const IMAGE_WAIT_TIMEOUT = 720;
const DEFAULT_EXEC_TIMEOUT = 60;
const EXEC_HTTP_GRACE = 30;
const NETWORK_WAIT_TIMEOUT = 60;
// One call waits 10 s for the node, and up to about 30 s when the cluster is slow.
const NETWORK_HTTP_TIMEOUT = 45;
// The one list the server takes for "allowlist" for now.
const DEFAULT_ALLOW = ["api.deepinfra.com"];

const RUNNING: SandboxState = "running";
const STOPPED: SandboxState = "stopped";
const TERMINAL_STATES = new Set<SandboxState>(["failed", "deleted"]);

/** Handle to one sandbox. Fields mirror the server; refresh() updates them. */
export class Sandbox {
  private info: SandboxInfo;
  /** The client backing this sandbox's requests. Not part of the stable public API. */
  declare readonly _client: DeepInfraClient;
  readonly fs: SandboxFS;

  constructor(
    info: SandboxInfo,
    { client }: { client?: DeepInfraClient } = {},
  ) {
    this.info = info;
    // Non-enumerable so console.log/util.inspect/JSON.stringify on a Sandbox
    // never traverse into the client (and, via it, anything sensitive).
    Object.defineProperty(this, "_client", {
      value: client ?? defaultClient(),
      enumerable: false,
    });
    this.fs = new SandboxFS(this);
  }

  get id(): string {
    return this.info.sandbox_id;
  }

  get plan(): string {
    return this.info.plan;
  }

  get image(): string {
    return this.info.image;
  }

  get state(): SandboxState {
    return this.info.state;
  }

  get tags(): Record<string, string> {
    return this.info.tags;
  }

  get createdAt(): number {
    return this.info.created_at;
  }

  get provider(): string {
    return this.info.provider;
  }

  /** Why the sandbox failed; empty unless its state is "failed". */
  get failReason(): string {
    return this.info.fail_reason ?? "";
  }

  /** The network rule; null from a server older than network rules. */
  get network(): SandboxNetwork | null {
    return this.info.network ?? null;
  }

  toString(): string {
    return `Sandbox(id=${JSON.stringify(this.id)}, state=${JSON.stringify(this.state)}, plan=${JSON.stringify(this.plan)})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }

  /** Same intent as Python's __exit__: best-effort cleanup for `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    try {
      await this.terminate();
    } catch (error) {
      if (!(error instanceof NotFoundError)) {
        throw error;
      }
    }
  }

  // -- constructors --

  /** Create a sandbox; by default block until it is running. */
  static async create({
    plan = "",
    image = "",
    timeout,
    tags,
    network,
    wait = true,
    waitTimeout,
    client,
  }: CreateOptions = {}): Promise<Sandbox> {
    const c = client ?? defaultClient();
    const response = await c.request(
      createSpec(plan, image, timeout, tags, network),
    );
    const body = parseJsonBody(response.data) as { sandbox_id: string };
    const sandbox = new Sandbox(
      parseSandboxInfo({ sandbox_id: body.sandbox_id }),
      {
        client: c,
      },
    );
    await (wait
      ? sandbox.waitUntilRunning(waitTimeout ?? defaultWaitTimeout(image))
      : sandbox.refresh());
    return sandbox;
  }

  static async fromId(
    sandboxId: string,
    { client }: { client?: DeepInfraClient } = {},
  ): Promise<Sandbox> {
    const c = client ?? defaultClient();
    const response = await c.request(getSpec(sandboxId));
    return new Sandbox(
      parseSandboxInfo(parseJsonBody(response.data) as Record<string, unknown>),
      {
        client: c,
      },
    );
  }

  /** List this account's sandboxes, optionally filtered by tag subset. */
  static async list({
    tags,
    client,
  }: { tags?: Record<string, string>; client?: DeepInfraClient } = {}): Promise<
    Sandbox[]
  > {
    const c = client ?? defaultClient();
    const response = await c.request(listSpec());
    const items = parseJsonBody(response.data) as Record<string, unknown>[];
    return fromList(items, tags, c);
  }

  /** List available sandbox plans with their specs and hourly pricing. */
  static async catalog({ client }: { client?: DeepInfraClient } = {}): Promise<
    SandboxPlan[]
  > {
    const c = client ?? defaultClient();
    const response = await c.request(catalogSpec());
    const items = parseJsonBody(response.data) as Record<string, unknown>[];
    return items.map((item) => parseSandboxPlan(item));
  }

  // -- lifecycle --

  async refresh(): Promise<this> {
    const response = await this._client.request(getSpec(this.id));
    this.info = parseSandboxInfo(
      parseJsonBody(response.data) as Record<string, unknown>,
    );
    return this;
  }

  /** Seconds; by default 300, or 720 for a sandbox with a custom image. */
  waitUntilRunning(timeout = defaultWaitTimeout(this.image)): Promise<this> {
    return this.waitForState(RUNNING, timeout);
  }

  waitUntilStopped(timeout = DEFAULT_WAIT_TIMEOUT): Promise<this> {
    return this.waitForState(STOPPED, timeout);
  }

  /**
   * Stop the sandbox (frees compute, keeps disk).
   *
   * Stopping is asynchronous server-side; by default block until the state
   * is "stopped", so a following start() cannot race it.
   */
  async stop({
    wait = true,
    waitTimeout = DEFAULT_WAIT_TIMEOUT,
  }: WaitOptions = {}): Promise<void> {
    await this._client.request(opSpec(this.id, "stop"));
    if (wait) {
      await this.waitUntilStopped(waitTimeout);
    }
  }

  /** Start a stopped sandbox; on another node a custom image is pulled again. */
  async start({ wait = true, waitTimeout }: WaitOptions = {}): Promise<void> {
    await this._client.request(opSpec(this.id, "start"));
    if (wait) {
      await this.waitUntilRunning(waitTimeout);
    }
  }

  /**
   * Change what a running or stopped sandbox can reach. By default resolve
   * once the rule is in force; with `wait: false` it may still be "pending".
   * Throws SandboxError if another call changed the rule meanwhile, and
   * SandboxFailedError if the sandbox failed or was deleted during the wait.
   */
  async setNetwork(
    rule: NetworkRule,
    {
      allow,
      wait = true,
      waitTimeout = NETWORK_WAIT_TIMEOUT,
    }: SetNetworkOptions = {},
  ): Promise<SandboxNetwork> {
    const body = networkBody(rule, allow);
    const deadline = Date.now() + waitTimeout * 1000;
    const delays = backoffDelays();
    let network = await this.putNetwork(body);
    let pollError: Error | undefined;
    while (wait && network.status === "pending") {
      const delay = delays.next().value;
      if (Date.now() + delay * 1000 > deadline) {
        throw new SandboxTimeoutError(
          `Network rule of sandbox ${this.id} still pending after ${waitTimeout}s` +
            lastPollText(pollError),
          { sandboxId: this.id },
        );
      }
      await sleep(delay * 1000);
      pollError = await transientErrorOf(async () => {
        network = await this.repeatNetwork(body);
      });
    }
    return network;
  }

  async terminate(): Promise<void> {
    await this._client.request(deleteSpec(this.id));
  }

  // -- execution --

  /** Run a command and return its aggregated stdout/stderr/returncode. */
  exec(cmd: string, ...args: string[]): Promise<ExecResult>;
  exec(cmd: string, ...args: [...string[], ExecOptions]): Promise<ExecResult>;
  exec(cmd: string, ...args: Array<string | ExecOptions>): Promise<ExecResult> {
    return foldExecEvents(this.execEvents([cmd, ...args]));
  }

  /**
   * Run a command and yield its output while it runs; the last event is its
   * exit status. The command starts when iteration starts. Leaving the loop
   * early stops the reading, not the command, which runs until it exits or
   * reaches its timeout. It then no longer counts as activity: the sandbox's
   * idle timeout can stop it, so keep that longer than the command.
   */
  execStream(cmd: string, ...args: string[]): AsyncGenerator<ExecEvent>;
  execStream(
    cmd: string,
    ...args: [...string[], ExecOptions]
  ): AsyncGenerator<ExecEvent>;
  execStream(
    cmd: string,
    ...args: Array<string | ExecOptions>
  ): AsyncGenerator<ExecEvent> {
    return this.execEvents([cmd, ...args]);
  }

  /**
   * Run a Python snippet (python3 -c).
   *
   * For large scripts prefer fs.write("/workspace/script.py", code) then
   * exec("python3", "/workspace/script.py").
   */
  runPython(code: string, options: ExecOptions = {}): Promise<ExecResult> {
    return this.exec("python3", "-c", code, options);
  }

  // -- internals --

  private async putNetwork(body: NetworkBody): Promise<SandboxNetwork> {
    const response = await this._client.request({
      method: "PUT",
      path: idPath(this.id, "network"),
      json: body,
      timeout: NETWORK_HTTP_TIMEOUT,
    });
    const network = parseSandboxNetwork(
      parseJsonBody(response.data) as Record<string, unknown>,
    );
    this.info.network = network;
    this.checkNetworkMode(network, body.mode);
    return network;
  }

  /**
   * Check the rule before the PUT, so as not to undo another call's change.
   * The PUT makes the server wait for the node; a GET alone can lag a minute.
   */
  private async repeatNetwork(body: NetworkBody): Promise<SandboxNetwork> {
    const current = await this.freshNetwork(body);
    if (current && current.status !== "pending") {
      return current;
    }
    const network = await this.putNetwork(body);
    // No status: the sandbox no longer runs, and the reply does not say why.
    return network.status
      ? network
      : (await this.freshNetwork(body)) ?? network;
  }

  private async freshNetwork(
    body: NetworkBody,
  ): Promise<SandboxNetwork | null> {
    await this.refresh();
    this.checkWaitState(RUNNING);
    if (this.network) {
      this.checkNetworkMode(this.network, body.mode);
    }
    return this.network;
  }

  private checkNetworkMode(network: SandboxNetwork, requested: string): void {
    if (network.mode !== requested) {
      throw new SandboxError(
        `Network rule of sandbox ${this.id} was changed to ${JSON.stringify(network.mode)} by another call`,
      );
    }
  }

  private async *execEvents(
    args: Array<string | ExecOptions>,
  ): AsyncGenerator<ExecEvent> {
    const { command, options } = splitExecArgs(args);
    const { signal } = options;
    let exited = false;
    try {
      const response = await this._client.stream(
        this.execSpec(command, options.timeout),
        signal,
      );
      for await (const event of toExecEvents(iterNdjson(response.data))) {
        if (event.type === "exit") {
          exited = true;
        }
        yield event;
      }
    } catch (error) {
      // After the exit event the command has finished, and an abort or a
      // dropped connection only cut off the end of the response.
      if (exited && (signal?.aborted || error instanceof APIConnectionError)) {
        return;
      }
      // An abort surfaces as a transport error; rethrow the caller's reason.
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      throw error;
    }
  }

  private async waitForState(
    target: SandboxState,
    timeoutSeconds: number,
  ): Promise<this> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    const delays = backoffDelays();
    for (;;) {
      const pollError = await transientErrorOf(() => this.refresh());
      if (!pollError) {
        this.checkWaitState(target);
        if (this.reached(target)) {
          return this;
        }
      }
      const delay = delays.next().value;
      if (Date.now() + delay * 1000 > deadline) {
        throw this.waitTimeoutError(target, timeoutSeconds, pollError);
      }
      await sleep(delay * 1000);
    }
  }

  /** A running sandbox refuses exec until a rule narrower than public is in force. */
  private reached(target: SandboxState): boolean {
    return (
      this.state === target &&
      (target !== RUNNING || !this.restrictionPending())
    );
  }

  private restrictionPending(): boolean {
    return (
      this.network !== null &&
      this.network.mode !== "public" &&
      this.network.status === "pending"
    );
  }

  private checkWaitState(target: SandboxState): void {
    if (TERMINAL_STATES.has(this.state) && this.state !== target) {
      const reason = this.failReason ? `: ${this.failReason}` : "";
      throw new SandboxFailedError(
        `Sandbox ${this.id} entered state ${JSON.stringify(this.state)}${reason}`,
        {
          sandboxId: this.id,
          failReason: this.failReason,
        },
      );
    }
  }

  private waitTimeoutError(
    target: SandboxState,
    timeoutSeconds: number,
    pollError?: Error,
  ): SandboxTimeoutError {
    const pending = this.restrictionPending()
      ? " with its network rule pending"
      : "";
    return new SandboxTimeoutError(
      `Sandbox ${this.id} still ${JSON.stringify(this.state)}${pending} (waiting for ${JSON.stringify(target)}) ` +
        `after ${timeoutSeconds}s (terminate it if unwanted)${lastPollText(pollError)}`,
      { sandboxId: this.id },
    );
  }

  private execSpec(
    command: string[],
    timeout: Duration | undefined,
  ): RequestSpec {
    const timeoutSeconds = timeout === undefined ? 0 : parseDuration(timeout);
    // This is an axios idle timeout (resets on each received chunk), not a
    // hard cap on total exec duration — it outlives the server-side command
    // timeout so the server's kill surfaces as a terminal error line, not a
    // socket error.
    const httpTimeout =
      (timeoutSeconds || DEFAULT_EXEC_TIMEOUT) + EXEC_HTTP_GRACE;
    return {
      method: "POST",
      path: idPath(this.id, "exec"),
      json: { command, timeout_seconds: timeoutSeconds },
      timeout: httpTimeout,
    };
  }
}

function splitExecArgs(args: Array<string | ExecOptions>): {
  command: string[];
  options: ExecOptions;
} {
  const last = args.at(-1);
  if (args.length > 0 && typeof last === "object" && last !== null) {
    return { command: args.slice(0, -1) as string[], options: last };
  }
  return { command: args as string[], options: {} };
}

function fromList(
  items: Record<string, unknown>[],
  tags: Record<string, string> | undefined,
  client: DeepInfraClient,
): Sandbox[] {
  const sandboxes = items.map(
    (item) => new Sandbox(parseSandboxInfo(item), { client }),
  );
  return tags ? sandboxes.filter((sb) => tagsMatch(tags, sb.tags)) : sandboxes;
}

function defaultWaitTimeout(image: string): number {
  return image ? IMAGE_WAIT_TIMEOUT : DEFAULT_WAIT_TIMEOUT;
}

function isTransient(
  error: unknown,
): error is APIConnectionError | APIStatusError {
  return (
    error instanceof APIConnectionError ||
    (error instanceof APIStatusError &&
      (error.statusCode >= 500 || error.statusCode === 429))
  );
}

/**
 * Run one poll of a wait: an error a later poll may not hit (5xx, 429, no
 * response) is returned, so one failed poll does not end the wait.
 */
async function transientErrorOf(
  poll: () => Promise<unknown>,
): Promise<Error | undefined> {
  try {
    await poll();
    return undefined;
  } catch (error) {
    if (isTransient(error)) {
      return error;
    }
    throw error;
  }
}

function lastPollText(pollError?: Error): string {
  return pollError
    ? `; the last status check failed: ${pollError.message}`
    : "";
}

function createSpec(
  plan: string,
  image: string,
  timeout: Duration | undefined,
  tags: Record<string, string> | undefined,
  network: NetworkRule | null | undefined,
): RequestSpec {
  return {
    method: "POST",
    path: SANDBOXES,
    json: {
      plan,
      tags: tags ?? {},
      timeout_seconds: timeout === undefined ? 0 : parseDuration(timeout),
      ...(image ? { image } : {}),
      ...(network === undefined || network === null
        ? {}
        : { network: networkBody(network) }),
    },
  };
}

interface NetworkBody {
  mode: string;
  allow: string[];
}

/** The wire form of a rule; the server refuses a list its mode does not take. */
function networkBody(rule: NetworkRule, allow?: string[]): NetworkBody {
  const given: { mode: string; allow?: string[] } =
    typeof rule === "string" ? { mode: rule } : rule;
  return {
    mode: given.mode,
    allow:
      allow ??
      given.allow ??
      (given.mode === "allowlist" ? [...DEFAULT_ALLOW] : []),
  };
}

function getSpec(sandboxId: string): RequestSpec {
  return { method: "GET", path: idPath(sandboxId), retryConnect: true };
}

function listSpec(): RequestSpec {
  return { method: "GET", path: SANDBOXES, retryConnect: true };
}

function catalogSpec(): RequestSpec {
  return { method: "GET", path: `${SANDBOXES}/catalog`, retryConnect: true };
}

function opSpec(sandboxId: string, op: string): RequestSpec {
  return { method: "POST", path: idPath(sandboxId, op) };
}

function deleteSpec(sandboxId: string): RequestSpec {
  return { method: "DELETE", path: idPath(sandboxId) };
}

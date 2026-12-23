import { DeepInfraClient } from "@/lib/http";
import { Duration } from "@/lib/sandbox/duration";
import { SandboxNetworkMode } from "@/lib/sandbox/sandbox-info";

export interface ExecOptions {
  timeout?: Duration;
  /**
   * Stop waiting for the command: the pending call or loop throws the
   * signal's reason. The command keeps running in the sandbox until it exits
   * or times out. Once the exit status has arrived, aborting has no effect.
   */
  signal?: AbortSignal;
}

export interface WaitOptions {
  wait?: boolean;
  /** Seconds. 300 by default, 720 for a sandbox with a custom image, whose first pull can take minutes. */
  waitTimeout?: number;
}

/** A mode, or a whole rule such as another sandbox's `network`. */
export type NetworkRule =
  | SandboxNetworkMode
  | { mode: SandboxNetworkMode; allow?: string[] };

export interface SetNetworkOptions {
  /** The hosts an "allowlist" rule reaches; only ["api.deepinfra.com"], the default, for now. */
  allow?: string[];
  /** Resolve once the rule is in force (the default), or after one call. */
  wait?: boolean;
  /** Seconds, 60 by default. */
  waitTimeout?: number;
}

export interface CreateOptions extends WaitOptions {
  plan?: string;
  /**
   * A public container image to boot instead of the default one, e.g.
   * "python:3.12-slim". It needs /bin/sh; the server pins it to its
   * linux/amd64 digest.
   */
  image?: string;
  timeout?: Duration;
  tags?: Record<string, string>;
  /**
   * What the sandbox can reach: "public" (the default), "allowlist" (only
   * api.deepinfra.com, and DNS) or "blocked". null means not given.
   */
  network?: NetworkRule | null;
  client?: DeepInfraClient;
}

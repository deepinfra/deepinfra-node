import { DeepInfraClient } from "@/lib/http";
import { Duration } from "@/lib/sandbox/duration";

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
  /** Seconds. 300 by default, 600 for a sandbox with a custom image, whose first pull can take minutes. */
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
  client?: DeepInfraClient;
}

/**
 * A sandbox's lifecycle state. The known values are listed for autocomplete
 * and typo-catching, but `string & {}` keeps the type open so an unrecognized
 * value from the server still widens instead of erroring.
 */
export type SandboxState =
  | "running"
  | "stopped"
  | "failed"
  | "deleted"
  | (string & {});

/** What a sandbox can reach; open for the same reason as SandboxState. */
export type SandboxNetworkMode =
  | "public"
  | "allowlist"
  | "blocked"
  | (string & {});

/** A sandbox's network rule, and whether it is in force yet. */
export interface SandboxNetwork {
  mode: SandboxNetworkMode;
  allow: string[];
  /** "pending" until the sandbox's node confirms the rule; null unless the sandbox runs. */
  status?: "applied" | "pending" | (string & {}) | null;
}

export function parseSandboxNetwork(
  data: Record<string, unknown>,
): SandboxNetwork {
  return {
    mode: (data.mode as SandboxNetworkMode) ?? "public",
    allow: (data.allow as string[]) ?? [],
    status: (data.status as SandboxNetwork["status"]) ?? null,
  };
}

/** Server-side view of a sandbox (GET /v1/sandboxes/{id}). */
export interface SandboxInfo {
  sandbox_id: string;
  plan: string;
  image: string;
  state: SandboxState;
  tags: Record<string, string>;
  created_at: number;
  provider: string;
  /** Why the sandbox failed; empty unless its state is "failed". */
  fail_reason?: string;
  /** null from a server older than network rules. */
  network?: SandboxNetwork | null;
}

export function parseSandboxInfo(data: Record<string, unknown>): SandboxInfo {
  return {
    sandbox_id: (data.sandbox_id as string) ?? "",
    plan: (data.plan as string) ?? "",
    image: (data.image as string) ?? "",
    state: (data.state as SandboxState) ?? "",
    tags: (data.tags as Record<string, string>) ?? {},
    created_at: (data.created_at as number) ?? 0,
    provider: (data.provider as string) ?? "",
    fail_reason: (data.fail_reason as string) ?? "",
    network: data.network
      ? parseSandboxNetwork(data.network as Record<string, unknown>)
      : null,
  };
}

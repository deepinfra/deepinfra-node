const requestMock = jest.fn();
jest.mock("axios", () => {
  return {
    create: jest.fn(() => ({ request: requestMock })),
    isAxiosError: jest.fn(() => false),
  };
});
jest.mock("@/lib/utils/backoff", () => ({
  ...jest.requireActual("@/lib/utils/backoff"),
  sleep: jest.fn(() => Promise.resolve()),
}));

import {
  CapacityError,
  ConflictError,
  DeepInfraClient,
  NetworkRule,
  Sandbox,
  SandboxError,
  SandboxFailedError,
  SandboxTimeoutError,
} from "@/index";
import { sleep } from "@/lib/utils/backoff";

const API_HOSTS = ["api.deepinfra.com"];
const client = new DeepInfraClient("test-key");

function reply(body: unknown, status = 200) {
  return {
    status,
    statusText: "",
    data: Buffer.from(JSON.stringify(body)),
    headers: {},
    config: {},
  };
}

function rule(mode: string, status: string | null = null) {
  return { mode, allow: mode === "allowlist" ? API_HOSTS : [], status };
}

function info(network?: unknown) {
  return { sandbox_id: "sb_1", state: "running", network };
}

function sentMethods() {
  return requestMock.mock.calls.map(([call]) => call.method);
}

function runningSandbox() {
  return new Sandbox(
    {
      sandbox_id: "sb_1",
      plan: "",
      image: "",
      state: "running",
      tags: {},
      created_at: 0,
      provider: "",
    },
    { client },
  );
}

describe("Sandbox network rules", () => {
  beforeEach(() => {
    requestMock.mockReset();
    // Not a transient error, so a request too many ends a wait.
    requestMock.mockRejectedValue(new Error("unexpected request"));
  });

  it.each<[NetworkRule, unknown]>([
    ["blocked", { mode: "blocked", allow: [] }],
    ["allowlist", { mode: "allowlist", allow: API_HOSTS }],
    [{ mode: "allowlist" }, { mode: "allowlist", allow: API_HOSTS }],
    [
      { mode: "allowlist", allow: ["x.com"] },
      { mode: "allowlist", allow: ["x.com"] },
    ],
    // An empty list is not widened to the default one: the server refuses it.
    [
      { mode: "allowlist", allow: [] },
      { mode: "allowlist", allow: [] },
    ],
    // A rule read from the API goes back without its status.
    [rule("blocked", "applied"), { mode: "blocked", allow: [] }],
  ])("create() sends the rule %j as %j", async (network, sent) => {
    requestMock
      .mockResolvedValueOnce(reply({ sandbox_id: "sb_1" }))
      .mockResolvedValueOnce(reply(info(rule("blocked", "applied"))));

    const sb = await Sandbox.create({ network, client });

    expect(requestMock.mock.calls[0][0].data.network).toEqual(sent);
    expect(sb.network).toEqual(rule("blocked", "applied"));
  });

  it("create() sends no network without a rule, and an old server reports null", async () => {
    requestMock
      .mockResolvedValueOnce(reply({ sandbox_id: "sb_1" }))
      .mockResolvedValueOnce(reply(info()));

    const sb = await Sandbox.create({ client });

    expect(requestMock.mock.calls[0][0].data).not.toHaveProperty("network");
    expect(sb.network).toBeNull();
  });

  it.each([
    ["blocked", 2],
    ["public", 1],
  ])(
    "create() with a pending %s rule polls %i time(s)",
    async (mode, polls) => {
      requestMock
        .mockResolvedValueOnce(reply({ sandbox_id: "sb_1" }))
        .mockResolvedValueOnce(reply(info(rule(mode, "pending"))))
        .mockResolvedValueOnce(reply(info(rule(mode, "applied"))));

      await Sandbox.create({ network: mode, client });

      expect(requestMock).toHaveBeenCalledTimes(1 + polls);
    },
  );

  it("create() takes the null network of another handle as not given", async () => {
    requestMock
      .mockResolvedValueOnce(reply({ sandbox_id: "sb_2" }))
      .mockResolvedValueOnce(reply(info()));
    const other = runningSandbox();
    expect(other.network).toBeNull();

    await Sandbox.create({ network: other.network, client });

    expect(requestMock.mock.calls[0][0].data).not.toHaveProperty("network");
  });

  it("setNetwork() repeats the PUT until the rule is applied", async () => {
    requestMock
      .mockResolvedValueOnce(reply(rule("allowlist", "pending")))
      .mockResolvedValueOnce(reply(info(rule("allowlist", "pending"))))
      .mockResolvedValueOnce(reply(rule("allowlist", "applied")));

    const sb = runningSandbox();
    const network = await sb.setNetwork("allowlist");

    expect(network).toEqual(rule("allowlist", "applied"));
    expect(sb.network).toEqual(network);
    expect(sentMethods()).toEqual(["PUT", "GET", "PUT"]);
    for (const index of [0, 2]) {
      expect(requestMock.mock.calls[index][0]).toMatchObject({
        method: "PUT",
        url: "https://api.deepinfra.com/v1/sandboxes/sb_1/network",
        data: { mode: "allowlist", allow: API_HOSTS },
      });
    }
  });

  it("setNetwork() sends no second PUT once a check sees the rule applied", async () => {
    requestMock
      .mockResolvedValueOnce(reply(rule("blocked", "pending")))
      .mockResolvedValueOnce(reply(info(rule("blocked", "applied"))));

    const network = await runningSandbox().setNetwork("blocked");

    expect(network).toEqual(rule("blocked", "applied"));
    expect(sentMethods()).toEqual(["PUT", "GET"]);
  });

  it("setNetwork() does not overwrite a rule another call set meanwhile", async () => {
    requestMock
      .mockResolvedValueOnce(reply(rule("public", "pending")))
      .mockResolvedValueOnce(reply(info(rule("blocked", "pending"))));

    const sb = runningSandbox();
    const error = await sb.setNetwork("public").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).message).toBe(
      'Network rule of sandbox sb_1 was changed to "blocked" by another call',
    );
    expect(sb.network).toEqual(rule("blocked", "pending"));
    expect(sentMethods()).toEqual(["PUT", "GET"]);
  });

  it("setNetwork() rejects when the reply names another mode, wait: false included", async () => {
    requestMock.mockResolvedValueOnce(reply(rule("public", "applied")));

    const sb = runningSandbox();
    await expect(sb.setNetwork("blocked", { wait: false })).rejects.toThrow(
      'was changed to "public" by another call',
    );
    expect(sb.network).toEqual(rule("public", "applied"));
  });

  it("setNetwork() keeps waiting after a failed check and a failed repeat", async () => {
    requestMock
      .mockResolvedValueOnce(reply(rule("blocked", "pending")))
      .mockResolvedValueOnce(reply({ error: "oops" }, 500))
      .mockResolvedValueOnce(reply(info(rule("blocked", "pending"))))
      .mockResolvedValueOnce(reply({ error: "slow down" }, 429))
      .mockResolvedValueOnce(reply(info(rule("blocked", "pending"))))
      .mockResolvedValueOnce(reply(rule("blocked", "applied")));

    const network = await runningSandbox().setNetwork("blocked");

    expect(network.status).toBe("applied");
    expect(sentMethods()).toEqual(["PUT", "GET", "GET", "PUT", "GET", "PUT"]);
  });

  it("setNetwork() names the last failure when it times out", async () => {
    requestMock
      .mockResolvedValueOnce(reply(rule("blocked", "pending")))
      .mockResolvedValue(reply({ error: "oops" }, 500));

    // Room for one repeat; sleep() is mocked, so the clock is moved by hand.
    const start = Date.now();
    const now = jest.spyOn(Date, "now").mockReturnValue(start);
    jest.mocked(sleep).mockImplementationOnce(async () => {
      now.mockReturnValue(start + 1000);
    });
    const error = await runningSandbox()
      .setNetwork("blocked", { waitTimeout: 1 })
      .catch((e: unknown) => e);
    now.mockRestore();

    expect(error).toBeInstanceOf(SandboxTimeoutError);
    expect((error as Error).message).toMatch(
      /still pending after 1s; the last status check failed: .*oops/,
    );
  });

  it("setNetwork() rejects at once when the first PUT fails", async () => {
    requestMock.mockResolvedValueOnce(reply({ error: "unavailable" }, 503));

    await expect(runningSandbox().setNetwork("blocked")).rejects.toThrow(
      CapacityError,
    );
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it("setNetwork() with wait: false resolves with a pending rule", async () => {
    requestMock.mockResolvedValueOnce(reply(rule("blocked", "pending")));

    const network = await runningSandbox().setNetwork("blocked", {
      wait: false,
    });

    expect(network.status).toBe("pending");
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it("setNetwork() on a stopped sandbox does not wait", async () => {
    requestMock.mockResolvedValueOnce(reply(rule("blocked")));

    const network = await runningSandbox().setNetwork("blocked");

    expect(network.status).toBeNull();
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  // The state is first seen by the check before the PUT, or by the one after it.
  it.each([
    ["failed", false],
    ["failed", true],
    ["deleted", false],
    ["deleted", true],
  ])(
    "setNetwork() rejects when the sandbox is %s meanwhile (after a PUT: %s)",
    async (state, afterPut) => {
      requestMock.mockResolvedValueOnce(reply(rule("blocked", "pending")));
      if (afterPut) {
        requestMock
          .mockResolvedValueOnce(reply(info(rule("blocked", "pending"))))
          .mockResolvedValueOnce(reply(rule("blocked")));
      }
      requestMock.mockResolvedValueOnce(
        reply({ ...info(rule("blocked")), state, fail_reason: "node lost" }),
      );

      const error = await runningSandbox()
        .setNetwork("blocked")
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SandboxFailedError);
      expect((error as SandboxFailedError).message).toBe(
        `Sandbox sb_1 entered state "${state}": node lost`,
      );
      expect((error as SandboxFailedError).failReason).toBe("node lost");
    },
  );

  it.each(["stopping", "stopped"])(
    "setNetwork() resolves when the sandbox is %s meanwhile",
    async (state) => {
      requestMock
        .mockResolvedValueOnce(reply(rule("blocked", "pending")))
        .mockResolvedValueOnce(reply(info(rule("blocked", "pending"))))
        .mockResolvedValueOnce(reply(rule("blocked")))
        .mockResolvedValueOnce(reply({ ...info(rule("blocked")), state }));

      const sb = runningSandbox();
      const network = await sb.setNetwork("blocked");

      expect(network).toEqual(rule("blocked"));
      expect(sb.state).toBe(state);
    },
  );

  it("setNetwork() times out with the sandbox id", async () => {
    requestMock.mockResolvedValue(reply(rule("blocked", "pending")));

    const error = await runningSandbox()
      .setNetwork("blocked", { waitTimeout: 0 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SandboxTimeoutError);
    expect((error as SandboxTimeoutError).message).toContain("still pending");
    expect((error as SandboxTimeoutError).sandboxId).toBe("sb_1");
  });

  it("setNetwork() in the wrong state rejects with ConflictError", async () => {
    requestMock.mockResolvedValueOnce(reply({ error: "wrong state" }, 409));

    await expect(runningSandbox().setNetwork("blocked")).rejects.toThrow(
      ConflictError,
    );
  });
});

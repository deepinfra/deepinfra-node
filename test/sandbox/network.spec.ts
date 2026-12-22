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
  ConflictError,
  DeepInfraClient,
  NetworkRule,
  Sandbox,
  SandboxTimeoutError,
} from "@/index";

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

  it("setNetwork() repeats the PUT until the rule is applied", async () => {
    requestMock
      .mockResolvedValueOnce(reply(rule("allowlist", "pending")))
      .mockResolvedValueOnce(reply(rule("allowlist", "applied")));

    const sb = runningSandbox();
    const network = await sb.setNetwork("allowlist");

    expect(network).toEqual(rule("allowlist", "applied"));
    expect(sb.network).toEqual(network);
    expect(requestMock).toHaveBeenCalledTimes(2);
    for (const [call] of requestMock.mock.calls) {
      expect(call).toMatchObject({
        method: "PUT",
        url: "https://api.deepinfra.com/v1/sandboxes/sb_1/network",
        data: { mode: "allowlist", allow: API_HOSTS },
      });
    }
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

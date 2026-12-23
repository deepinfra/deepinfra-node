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

import { DeepInfraClient, RateLimitError, Sandbox } from "@/index";
import { sleep } from "@/lib/utils/backoff";

function reply(status: number, data: string) {
  return {
    status,
    statusText: "",
    data: Buffer.from(data),
    headers: {},
    config: {},
  };
}

const BUSY = reply(
  429,
  JSON.stringify({ detail: { error: "Too many file transfers at once" } }),
);

function sandbox(client = new DeepInfraClient("test-key")) {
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

describe("SandboxFS while the server has too many transfers", () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  it("repeats a refused call, more often than maxRetries", async () => {
    for (let i = 0; i < 4; i++) {
      requestMock.mockResolvedValueOnce(BUSY);
    }
    requestMock.mockResolvedValueOnce(reply(200, "{}"));
    await sandbox().fs.write("/workspace/a", "abc");
    expect(requestMock).toHaveBeenCalledTimes(5);
    expect(requestMock.mock.calls[4][0].data.toString()).toBe("abc");

    requestMock.mockResolvedValueOnce(BUSY);
    requestMock.mockResolvedValueOnce(reply(200, "abc"));
    const data = await sandbox().fs.read("/workspace/a");
    expect(data.toString()).toBe("abc");
  });

  // The first attempt alone takes longer than the minute.
  it("gives up a minute after the first refusal", async () => {
    let now = 0;
    requestMock.mockResolvedValue(BUSY).mockImplementationOnce(async () => {
      now += 90_000;
      return BUSY;
    });
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    jest.mocked(sleep).mockImplementation(async (ms) => {
      now += ms;
    });
    const error = await sandbox()
      .fs.read("/workspace/a")
      .catch((e: unknown) => e);
    clock.mockRestore();
    jest.mocked(sleep).mockImplementation(() => Promise.resolve());

    expect(error).toBeInstanceOf(RateLimitError);
    expect(now).toBeGreaterThan(90_000 + 45_000);
    expect(now).toBeLessThanOrEqual(90_000 + 60_000);
  });

  it("does not repeat other calls, or any with maxRetries 0", async () => {
    requestMock.mockResolvedValue(BUSY);
    const client = new DeepInfraClient("test-key");
    await expect(Sandbox.create({ client })).rejects.toThrow(RateLimitError);
    expect(requestMock).toHaveBeenCalledTimes(1);

    const once = new DeepInfraClient("test-key", { maxRetries: 0 });
    await expect(sandbox(once).fs.read("/workspace/a")).rejects.toThrow(
      RateLimitError,
    );
    expect(requestMock).toHaveBeenCalledTimes(2);
  });
});

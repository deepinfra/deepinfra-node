import { PassThrough, Readable } from "node:stream";
import { inspect } from "node:util";

const requestMock = jest.fn();
jest.mock("axios", () => {
  return {
    create: jest.fn(() => ({ request: requestMock })),
    isAxiosError: jest.fn(() => false),
  };
});

import {
  APIConnectionError,
  AuthenticationError,
  ConflictError,
  DeepInfraClient,
  Sandbox,
  SandboxFailedError,
  SandboxInfo,
  SandboxTimeoutError,
} from "@/index";

function jsonResponse(status: number, body: unknown) {
  return {
    status,
    statusText: "",
    data: Buffer.from(JSON.stringify(body)),
    headers: {},
    config: {},
  };
}

function bufferResponse(status: number, data: Buffer) {
  return { status, statusText: "", data, headers: {}, config: {} };
}

function streamResponse(status: number, lines: string[]) {
  return {
    status,
    statusText: "",
    data: Readable.from(lines.map((line) => Buffer.from(line))),
    headers: {},
    config: {},
  };
}

function openStreamResponse(body: Readable) {
  return { status: 200, statusText: "", data: body, headers: {}, config: {} };
}

function testSandbox(
  overrides: Partial<SandboxInfo> = {},
  client: DeepInfraClient,
) {
  return new Sandbox(
    {
      sandbox_id: "sb_1",
      plan: "",
      image: "",
      state: "running",
      tags: {},
      created_at: 0,
      provider: "",
      ...overrides,
    },
    { client },
  );
}

describe("Sandbox", () => {
  const client = new DeepInfraClient("test-key");

  beforeEach(() => {
    requestMock.mockReset();
  });

  it("create() posts to /v1/sandboxes and waits until running", async () => {
    requestMock
      .mockResolvedValueOnce(jsonResponse(200, { sandbox_id: "sb_1" }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          sandbox_id: "sb_1",
          state: "running",
          plan: "small",
          image: "",
          tags: { demo: "1" },
          created_at: 1_710_000_000,
          provider: "aws",
        }),
      );

    const sb = await Sandbox.create({
      plan: "small",
      tags: { demo: "1" },
      client,
    });

    expect(sb.id).toBe("sb_1");
    expect(sb.state).toBe("running");
    expect(sb.plan).toBe("small");
    expect(sb.tags).toEqual({ demo: "1" });
    expect(sb.provider).toBe("aws");
    expect(requestMock).toHaveBeenCalledTimes(2);

    const createCall = requestMock.mock.calls[0][0];
    expect(createCall.method).toBe("POST");
    expect(createCall.url).toBe("https://api.deepinfra.com/v1/sandboxes");
    expect(createCall.data).toEqual({
      plan: "small",
      tags: { demo: "1" },
      timeout_seconds: 0,
    });
    expect(createCall.headers.Authorization).toBe("Bearer test-key");
  });

  it.each([
    ["", 300],
    ["python:3.12-slim", 720],
  ])(
    "create() sends image %j only when given and waits %i s for it by default",
    async (image, waitTimeout) => {
      requestMock.mockResolvedValueOnce(
        jsonResponse(200, { sandbox_id: "sb_1" }),
      );
      const wait = jest
        .spyOn(Sandbox.prototype, "waitUntilRunning")
        .mockImplementation(function (this: Sandbox) {
          return Promise.resolve(this);
        });
      try {
        await Sandbox.create({ image, client });
        expect(requestMock.mock.calls[0][0].data.image).toBe(
          image || undefined,
        );
        expect(wait).toHaveBeenCalledWith(waitTimeout);
      } finally {
        wait.mockRestore();
      }
    },
  );

  it("waitUntilRunning() and start() wait 720 s by default for a custom image", async () => {
    requestMock.mockResolvedValueOnce(bufferResponse(200, Buffer.alloc(0)));
    const wait = jest
      .spyOn(Sandbox.prototype as any, "waitForState")
      .mockImplementation(function (this: Sandbox) {
        return Promise.resolve(this);
      });
    try {
      const sb = testSandbox(
        { image: "docker.io/library/python@sha256:abc", state: "stopped" },
        client,
      );
      await sb.waitUntilRunning();
      await sb.start();
      expect(wait.mock.calls).toEqual([
        ["running", 720],
        ["running", 720],
      ]);
    } finally {
      wait.mockRestore();
    }
  });

  it("create() keeps polling after a failed status check", async () => {
    requestMock
      .mockResolvedValueOnce(jsonResponse(200, { sandbox_id: "sb_1" }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "boom" }))
      .mockResolvedValueOnce(
        jsonResponse(200, { sandbox_id: "sb_1", state: "running" }),
      );

    const sb = await Sandbox.create({ client });

    expect(sb.state).toBe("running");
  });

  it("create() times out with the sandbox id when status checks keep failing", async () => {
    requestMock
      .mockResolvedValueOnce(jsonResponse(200, { sandbox_id: "sb_1" }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "boom" }));

    const error = await Sandbox.create({ client, waitTimeout: 0 }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(SandboxTimeoutError);
    expect((error as SandboxTimeoutError).sandboxId).toBe("sb_1");
    expect((error as SandboxTimeoutError).message).toContain("500: boom");
  });

  it("create() rejects with SandboxFailedError and the server's reason if the sandbox fails", async () => {
    const reason = "Container failed to start (StartError)";
    requestMock
      .mockResolvedValueOnce(jsonResponse(200, { sandbox_id: "sb_1" }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          sandbox_id: "sb_1",
          state: "failed",
          fail_reason: reason,
        }),
      );

    const error = await Sandbox.create({
      image: "gcr.io/distroless/static-debian12",
      client,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxFailedError);
    expect((error as SandboxFailedError).message).toContain(reason);
    expect((error as SandboxFailedError).failReason).toBe(reason);
    expect((error as SandboxFailedError).sandboxId).toBe("sb_1");
  });

  it("fromId() fetches and maps a sandbox's info", async () => {
    requestMock.mockResolvedValueOnce(
      jsonResponse(200, {
        sandbox_id: "sb_1",
        state: "running",
        plan: "medium",
      }),
    );

    const sb = await Sandbox.fromId("sb_1", { client });

    expect(sb.id).toBe("sb_1");
    expect(sb.plan).toBe("medium");
    expect(requestMock.mock.calls[0][0]).toMatchObject({
      method: "GET",
      url: "https://api.deepinfra.com/v1/sandboxes/sb_1",
    });
  });

  it("list() filters by tag subset client-side", async () => {
    requestMock.mockResolvedValueOnce(
      jsonResponse(200, [
        { sandbox_id: "sb_1", tags: { job: "etl-42" } },
        { sandbox_id: "sb_2", tags: { job: "other" } },
      ]),
    );

    const sandboxes = await Sandbox.list({ tags: { job: "etl-42" }, client });

    expect(sandboxes.map((sb) => sb.id)).toEqual(["sb_1"]);
  });

  it("catalog() returns plans with fields verbatim from the API", async () => {
    requestMock.mockResolvedValueOnce(
      jsonResponse(200, [
        { id: "small", vcpu: 2, ram_gb: 4, disk_gb: 20, price_per_hour: 0.1 },
      ]),
    );

    const plans = await Sandbox.catalog({ client });

    expect(plans).toEqual([
      { id: "small", vcpu: 2, ram_gb: 4, disk_gb: 20, price_per_hour: 0.1 },
    ]);
  });

  it("stop() posts the op and waits for the stopped state", async () => {
    requestMock
      .mockResolvedValueOnce(bufferResponse(200, Buffer.alloc(0)))
      .mockResolvedValueOnce(
        jsonResponse(200, { sandbox_id: "sb_1", state: "stopped" }),
      );

    const sb = testSandbox({}, client);
    await sb.stop();

    expect(sb.state).toBe("stopped");
    expect(requestMock.mock.calls[0][0]).toMatchObject({
      method: "POST",
      url: "https://api.deepinfra.com/v1/sandboxes/sb_1/stop",
    });
  });

  it("terminate() sends a DELETE for the sandbox id", async () => {
    requestMock.mockResolvedValueOnce(bufferResponse(200, Buffer.alloc(0)));

    const sb = testSandbox({}, client);
    await sb.terminate();

    expect(requestMock.mock.calls[0][0]).toMatchObject({
      method: "DELETE",
      url: "https://api.deepinfra.com/v1/sandboxes/sb_1",
    });
  });

  it("exec() streams NDJSON and folds it into an ExecResult", async () => {
    requestMock.mockResolvedValueOnce(
      streamResponse(200, ['{"stdout":"hi"}\n', '{"returncode":0}\n']),
    );

    const sb = testSandbox({}, client);
    const result = await sb.exec("echo", "hi");

    expect(result.stdout).toBe("hi");
    expect(result.returncode).toBe(0);
    expect(result.check()).toBe(result);

    const call = requestMock.mock.calls[0][0];
    expect(call.method).toBe("POST");
    expect(call.responseType).toBe("stream");
    expect(call.url).toBe("https://api.deepinfra.com/v1/sandboxes/sb_1/exec");
    expect(call.data).toEqual({ command: ["echo", "hi"], timeout_seconds: 0 });
  });

  it("exec() maps a non-2xx stream response to a typed error", async () => {
    requestMock.mockResolvedValueOnce(
      streamResponse(409, ['{"error":"sandbox is stopped"}']),
    );

    const sb = testSandbox({}, client);
    await expect(sb.exec("true")).rejects.toThrow(ConflictError);
  });

  it("execStream() yields each chunk as it arrives, then the exit status", async () => {
    const body = new PassThrough();
    requestMock.mockResolvedValueOnce(openStreamResponse(body));

    const sb = testSandbox({}, client);
    const events = sb.execStream("make", "-j4", { timeout: "5m" });

    body.write('{"stdout":"compiling\\n"}\n');
    expect(await events.next()).toEqual({
      done: false,
      value: { type: "stdout", data: "compiling\n" },
    });
    expect(body.writableEnded).toBe(false);

    body.end('{"stderr":"warning\\n"}\n{"returncode":2}\n');
    expect((await events.next()).value).toEqual({
      type: "stderr",
      data: "warning\n",
    });
    expect((await events.next()).value).toEqual({
      type: "exit",
      returncode: 2,
    });
    expect((await events.next()).done).toBe(true);

    const call = requestMock.mock.calls[0][0];
    expect(call.responseType).toBe("stream");
    expect(call.url).toBe("https://api.deepinfra.com/v1/sandboxes/sb_1/exec");
    expect(call.data).toEqual({
      command: ["make", "-j4"],
      timeout_seconds: 300,
    });
  });

  it("execStream() rejects with the signal's reason when aborted mid-stream", async () => {
    const body = new PassThrough();
    requestMock.mockResolvedValueOnce(openStreamResponse(body));
    const controller = new AbortController();

    const sb = testSandbox({}, client);
    const events = sb.execStream("sleep", "60", { signal: controller.signal });
    body.write('{"stdout":"started"}\n');
    await events.next();

    controller.abort();
    body.destroy(new Error("canceled")); // what axios does to the body on abort

    await expect(events.next()).rejects.toBe(controller.signal.reason);
    expect(requestMock.mock.calls[0][0].signal).toBe(controller.signal);
  });

  it("execStream() ends normally when aborted after the exit event", async () => {
    const body = new PassThrough();
    requestMock.mockResolvedValueOnce(openStreamResponse(body));
    const controller = new AbortController();

    const sb = testSandbox({}, client);
    const events = sb.execStream("true", { signal: controller.signal });
    body.write('{"returncode":0}\n');
    expect((await events.next()).value).toEqual({
      type: "exit",
      returncode: 0,
    });

    controller.abort();
    body.destroy(new Error("canceled")); // what axios does to the body on abort

    expect(await events.next()).toEqual({ done: true, value: undefined });
  });

  it("exec() returns the result when the connection drops after the exit event", async () => {
    const body = new PassThrough();
    requestMock.mockResolvedValueOnce(openStreamResponse(body));
    body.write('{"stdout":"hi"}\n{"returncode":3}\n');

    const result = testSandbox({}, client).exec("true");
    setImmediate(() => body.destroy(new Error("aborted")));

    expect(await result).toMatchObject({ stdout: "hi", returncode: 3 });
  });

  it("exec() rejects when the connection drops before the exit event", async () => {
    const body = new PassThrough();
    requestMock.mockResolvedValueOnce(openStreamResponse(body));
    body.write('{"stdout":"hi"}\n');

    const result = testSandbox({}, client).exec("true");
    setImmediate(() => body.destroy(new Error("aborted")));

    await expect(result).rejects.toThrow(APIConnectionError);
  });

  it("exec() rejects with the signal's reason when aborted before a response", async () => {
    const controller = new AbortController();
    controller.abort();
    requestMock.mockRejectedValueOnce(new Error("canceled"));

    const sb = testSandbox({}, client);
    await expect(sb.exec("true", { signal: controller.signal })).rejects.toBe(
      controller.signal.reason,
    );
  });

  it("leaving an execStream() loop early closes the response stream", async () => {
    const body = new PassThrough();
    requestMock.mockResolvedValueOnce(openStreamResponse(body));
    body.write('{"stdout":"y\\n"}\n');

    const sb = testSandbox({}, client);
    for await (const event of sb.execStream("yes")) {
      expect(event.type).toBe("stdout");
      break;
    }

    expect(body.destroyed).toBe(true);
  });

  it("runPython() sugars to exec('python3', '-c', code)", async () => {
    requestMock.mockResolvedValueOnce(
      streamResponse(200, ['{"stdout":"42"}\n{"returncode":0}\n']),
    );

    const sb = testSandbox({}, client);
    const result = await sb.runPython("print(21 * 2)");

    expect(result.stdout).toBe("42");
    expect(requestMock.mock.calls[0][0].data.command).toEqual([
      "python3",
      "-c",
      "print(21 * 2)",
    ]);
  });

  it("fs.write() PUTs octet-stream content and fs.read() GETs it back", async () => {
    requestMock
      .mockResolvedValueOnce(bufferResponse(200, Buffer.alloc(0)))
      .mockResolvedValueOnce(
        bufferResponse(200, Buffer.from("hello from the host\n")),
      );

    const sb = testSandbox({}, client);
    await sb.fs.write("/workspace/hello.txt", "hello from the host\n");
    const data = await sb.fs.read("/workspace/hello.txt");

    expect(data.toString("utf8")).toBe("hello from the host\n");

    const writeCall = requestMock.mock.calls[0][0];
    expect(writeCall.method).toBe("PUT");
    expect(writeCall.params).toEqual({ path: "/workspace/hello.txt" });
    expect(writeCall.headers["Content-Type"]).toBe("application/octet-stream");
    expect(Buffer.isBuffer(writeCall.data)).toBe(true);

    const readCall = requestMock.mock.calls[1][0];
    expect(readCall.method).toBe("GET");
    expect(readCall.params).toEqual({ path: "/workspace/hello.txt" });
  });

  it("maps error statuses to typed errors", async () => {
    requestMock.mockResolvedValueOnce(
      jsonResponse(401, { error: "bad token" }),
    );
    await expect(Sandbox.fromId("sb_x", { client })).rejects.toThrow(
      AuthenticationError,
    );

    requestMock.mockResolvedValueOnce(
      jsonResponse(409, { error: "sandbox stopped" }),
    );
    await expect(Sandbox.fromId("sb_x", { client })).rejects.toThrow(
      ConflictError,
    );
  });

  it("propagates a missing-API-key AuthenticationError as-is, not wrapped as a connection error", async () => {
    const unauthedClient = new DeepInfraClient("");

    await expect(
      Sandbox.fromId("sb_x", { client: unauthedClient }),
    ).rejects.toThrow(AuthenticationError);
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("never leaks the API key via console.log/util.inspect or JSON.stringify", () => {
    const secretClient = new DeepInfraClient("super-secret-key");
    const sb = testSandbox({}, secretClient);

    expect(inspect(secretClient)).not.toContain("super-secret-key");
    expect(inspect(sb, { depth: null })).not.toContain("super-secret-key");
    expect(JSON.stringify(secretClient)).not.toContain("super-secret-key");
    expect(JSON.stringify(sb)).not.toContain("super-secret-key");
    // the client itself should also never show up as an enumerable key on the sandbox
    expect(Object.keys(sb)).not.toContain("_client");
  });
});

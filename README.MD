# DeepInfra Node API Library
![npm](https://img.shields.io/npm/v/deepinfra)
![npm](https://img.shields.io/npm/dt/deepinfra)<br>


This library provides a simple way to interact with the DeepInfra API. 
<br>
<br>
Check out our docs [here.](https://deepinfra.github.io/deepinfra-node/)

## Installation

```bash
npm install deepinfra
```

## Sandboxes

Create an isolated Linux microVM, run bash/python inside it, move files in and
out, and tear it down — in a few lines:

```typescript
import { Sandbox } from "deepinfra";

const sb = await Sandbox.create({ plan: "small", timeout: "10m" }); // resolves once running

const r = await sb.exec(
  "bash",
  "-c",
  "pip install --break-system-packages pandas && python3 -c 'import pandas; print(pandas.__version__)'",
);
console.log(r.stdout, r.stderr, r.returncode);

const out = await sb.runPython("print(21 * 2)");
out.check(); // throws CommandFailedError on a non-zero exit code

await sb.fs.write("/workspace/in.csv", "a,b\n1,2\n");
const data = await sb.fs.read("/workspace/in.csv"); // Buffer

await sb.stop(); // frees compute, keeps disk; resolves once stopped
await sb.start(); // resumes on the same disk; resolves once running
await sb.terminate(); // deletes the sandbox (stays fetchable by id as "deleted" briefly)
```

`/workspace` is the only path `fs.write`/`fs.read` accept, and it's the only
part of the filesystem that survives `stop()`/`start()` — everything else
(e.g. packages installed with `pip`/`apt` outside it) resets to the sandbox's
image on restart, and the sandbox's idle timeout has the same effect as an
explicit `stop()`.

### Custom images

Boot from a public container image instead of the default one:

```typescript
const sb = await Sandbox.create({ image: "python:3.12-slim" });
console.log(sb.image); // docker.io/library/python:3.12-slim@sha256:...
```

The image comes from Docker Hub, `ghcr.io`, `quay.io`, `gcr.io`,
`public.ecr.aws`, `mcr.microsoft.com` or `nvcr.io`. It needs `/bin/sh`
(busybox is enough) and may be at most 4 GiB compressed and 20 GB unpacked.
It is pinned to its linux/amd64 digest at create, so `start()` later runs the
same image. Commands run as root, and the image's `ENTRYPOINT` and `CMD` are
not run. A first pull can take minutes, so with an image `create()` waits up
to 720 seconds by default. An image that cannot start leaves the sandbox
`failed`, and `SandboxFailedError.failReason` (or `sb.failReason`) says why.

### Docker

`docker` and `docker compose` work in the default image through `exec`:

```typescript
const sb = await Sandbox.create({ plan: "small" });
const r = await sb.exec("docker", "run", "--rm", "alpine", "echo", "hi", {
  timeout: "5m",
});
console.log(r.stdout); // hi
```

The Docker daemon starts on the first `docker` command, which takes about a
second longer. Images are gone after a `stop()`, and pulls need the `public`
[network rule](#network-rules). Docker is set up in the default image only. See the
[Docker docs](https://docs.deepinfra.com/sandboxes/overview#docker) for more.

### Network rules

A sandbox can reach the public internet by default. A network rule limits that:

```typescript
const offline = await Sandbox.create({ network: "blocked" }); // reaches nothing
const sb = await Sandbox.create({ network: "allowlist" }); // reaches only api.deepinfra.com, and DNS
console.log(sb.network); // { mode: "allowlist", allow: ["api.deepinfra.com"], status: "applied" }

await sb.setNetwork("public"); // works on a running or a stopped sandbox
```

`create()` resolves once the rule is in force. On a running sandbox
`setNetwork()` waits for that too, for up to about 60 seconds (`waitTimeout`),
then throws `SandboxTimeoutError`. If another call changes the rule meanwhile,
it throws `SandboxError`; if the sandbox fails or is deleted,
`SandboxFailedError`. With `wait: false` it resolves after one call, and the
rule may still be `pending`: until it is `applied`, the earlier rule may still
hold, and unless the new rule is `public`, `exec` and `fs` calls throw
`ConflictError` (409). Call `setNetwork()` again to wait for it. A sandbox with
a rule other than `public` takes longer to create.

`allowlist` limits where a sandbox connects, not what leaves it. Keep
unrestricted keys and keys with the `compute:sandbox` scope out of it: such a
key can change the rule, or create a sandbox without one.

### Streaming, cleanup, lookups and errors

Stream output while a command runs — the last event carries the exit code:

```typescript
for await (const event of sb.execStream(
  "bash",
  "-c",
  "pip install --break-system-packages requests",
  { timeout: "5m" },
)) {
  if (event.type === "stdout") process.stdout.write(event.data);
  else if (event.type === "stderr") process.stderr.write(event.data);
  else console.log("exit code", event.returncode);
}
```

`exec()` and `execStream()` also take an `AbortSignal` (`{ signal }`). Aborting
makes the pending call or loop throw the signal's reason. Neither aborting nor
leaving an `execStream()` loop early (`break`, `return` or an exception) stops
the command: it keeps running in the sandbox until it exits or reaches its
`timeout` (60 seconds by default). The sandbox no longer counts it as activity,
so the sandbox's idle `timeout` can stop it: keep that longer than the command.

Auto-terminate with `try`/`finally`:

```typescript
const sb = await Sandbox.create({ plan: "small" });
try {
  await sb.runPython("open('/workspace/out.txt', 'w').write('hi')");
  console.log((await sb.fs.read("/workspace/out.txt")).toString());
} finally {
  await sb.terminate();
}
```

Other lookups:

```typescript
import fs from "node:fs";

// Find existing sandboxes
const sb = await Sandbox.fromId("sb_...");
const etlBoxes = await Sandbox.list({ tags: { job: "etl-42" } });

// List available plans (id, vcpu, ram_gb, disk_gb, price_per_hour)
for (const plan of await Sandbox.catalog()) {
  console.log(plan.id, plan.vcpu, plan.ram_gb, plan.price_per_hour);
}

// Large scripts: upload, then run
await sb.fs.write(
  "/workspace/script.py",
  await fs.promises.readFile("script.py", "utf8"),
);
await sb.exec("python3", "/workspace/script.py", { timeout: "30m" });
```

Errors are typed: `AuthenticationError` (401), `NotFoundError` (404),
`ConflictError` (409, e.g. exec on a stopped sandbox), `RateLimitError`
(429; for sandboxes that's one of the per-account caps, on active sandboxes or
on all of them with stopped ones included — `TooManySandboxesError` is an
alias; `fs` calls throw it when there are too many file transfers at once, after
retrying for up to a minute from the first refusal, so try again later), `CapacityError` (503), plus SDK-side `SandboxTimeoutError` /
`SandboxFailedError` / `CommandFailedError`. If `Sandbox.create()` fails
while waiting for it to come up, the raised error carries `.sandboxId` so you
can inspect or terminate the sandbox it created; `SandboxFailedError` also
carries the server's `.failReason`.

See [`examples/sandbox-quickstart.ts`](examples/sandbox-quickstart.ts) for a runnable end-to-end example.

## Usage

### Use [text generation models](https://deepinfra.com/models/text-generation)

The Mixtral mixture of expert model, developed by Mistral AI, is an innovative experimental machine learning model that
leverages a mixture of 8 experts (MoE) within 7b models. Its release was facilitated via a torrent, and the model's
implementation remains in the experimental phase.\_

```typescript
import {TextGeneration} from "deepinfra";

const modelName = "mistralai/Mixtral-8x22B-Instruct-v0.1";
const apiKey = "YOUR_DEEPINFRA_API_KEY";
const main = async () => {
  const mixtral = new TextGeneration(modelName, apiKey);
  const body = {
    input: "What is the capital of France?",
  };
  const output = await mixtral.generate(body);
  const text = output.results[0].generated_text;
  console.log(text);
};

main();
```

### Use [text embedding models](https://deepinfra.com/models/embeddings)

Gte Base is an text embedding model that generates embeddings for the input text. The model is trained by Alibaba DAMO Academy.

```typescript
import { GteBase } from "deepinfra";

const apiKey = "YOUR_DEEPINFRA_API_KEY";
const modelName = "thenlper/gte-base";
const main = async () => {
  const gteBase = new Embeddings(modelName, apiKey);
  const body = {
    inputs: [
      "What is the capital of France?",
      "What is the capital of Germany?",
      "What is the capital of Italy?",
    ],
  };
  const output = await gteBase.generate(body);
  const embeddings = output.embeddings[0];
  console.log(embeddings);
};

main();
```

### Use [SDXL](https://deepinfra.com/stability-ai/sdxl) to generate images

SDXL requires unique parameters, therefore it requires different initialization.

```typescript
import { Sdxl } from "deepinfra";
import axios from "axios";
import fs from "fs";

const apiKey = "YOUR_DEEPINFRA_API_KEY";

const main = async () => {
  const model = new Sdxl(apiKey);

  const input = {
    prompt: "The quick brown fox jumps over the lazy dog with",
  };
  const response = await model.generate({ input });
  const { output } = response;
  const image = output[0];

  await axios.get(image, { responseType: "arraybuffer" }).then((response) => {
    fs.writeFileSync("image.png", response.data);
  });
};

main();
```

### Use [other text to image models](https://deepinfra.com/models/text-to-image)

```typescript
import { TextToImage } from "deepinfra";
import axios from "axios";
import fs from "fs";

const apiKey = "YOUR_DEEPINFRA_API_KEY";
const modelName = "stabilityai/stable-diffusion-2-1";
const main = async () => {
  const model = new TextToImage(modelName, apiKey);
  const input = {
    prompt: "The quick brown fox jumps over the lazy dog with",
  };

  const response = await model.generate(input);
  const { output } = response;
  const image = output[0];

  await axios.get(image, { responseType: "arraybuffer" }).then((response) => {
    fs.writeFileSync("image.png", response.data);
  });
};
main();
```

### Use [automatic speech recognition models](https://deepinfra.com/models/automatic-speech-recognition)

```typescript
import { AutomaticSpeechRecognition } from "deepinfra";

const apiKey = "YOUR_DEEPINFRA_API_KEY";
const modelName = "openai/whisper-base";

const main = async () => {
  const model = new AutomaticSpeechRecognition(modelName, apiKey);

  const input = {
    audio: path.join(__dirname, "audio.mp3"),
  };
  const response = await model.generate(input);
  const { text } = response;
  console.log(text);
};

main();
```

### Use [object detection models](https://deepinfra.com/models/object-detection)

```typescript
import { ObjectDetection } from "deepinfra";

const apiKey = "YOUR_DEEPINFRA_API_KEY";
const modelName = "hustvl/yolos-tiny";
const main = async () => {
  const model = new ObjectDetection(modelName, apiKey);

  const input = {
    image: path.join(__dirname, "image.jpg"),
  };
  const response = await model.generate(input);
  const { results } = response;
  console.log(results);
};
```

### Use [token classification models](https://deepinfra.com/models/token-classification)

```typescript
import { TokenClassification } from "deepinfra";

const apiKey = "YOUR_DEEPINFRA_API_KEY";
const modelName = "Davlan/bert-base-multilingual-cased-ner-hrl";

const main = async () => {
  const model = new TokenClassification(modelName, apiKey);

  const input = {
    text: "The quick brown fox jumps over the lazy dog",
  };
  const response = await model.generate(input);
  const { results } = response;
  console.log(results);
};
```

### Use [fill mask models](https://deepinfra.com/models/fill-mask)

```typescript
import { FillMask } from "deepinfra";

const apiKey = "YOUR_DEEPINFRA_API_KEY";
const modelName = "GroNLP/bert-base-dutch-cased";

const main = async () => {
  const model = new FillMask(modelName, apiKey);

  const body = {
    input: "Ik heb een [MASK] gekocht.",
  };

  const { results } = await model.generate(body);
  console.log(results);
};
```

### Use [image classification models](https://deepinfra.com/models/image-classification)

```typescript
import { ImageClassification } from "deepinfra";

const apiKey = "YOUR_DEEPINFRA_API_KEY";
const modelName = "google/vit-base-patch16-224";

const main = async () => {
  const model = new ImageClassification(modelName, apiKey);

  const body = {
    image: path.join(__dirname, "image.jpg"),
  };

  const { results } = await model.generate(body);
  console.log(results);
};
```

### Use [zero-shot image classification models](https://deepinfra.com/models/zero-shot-image-classification)

```typescript
import { ZeroShotImageClassification } from "deepinfra";

const apiKey = "YOUR_DEEPINFRA_API_KEY";
const modelName = "openai/clip-vit-base-patch32";

const main = async () => {
  const model = new ZeroShotImageClassification(modelName, apiKey);

  const body = {
    image: path.join(__dirname, "image.jpg"),
    candidate_labels: ["dog", "cat", "car"],
  };

  const { results } = await model.generate(body);
  console.log(results);
};
```

### Use [text classification models](https://deepinfra.com/models/text-classification)

```typescript
import { TextClassification } from "deepinfra";

const apiKey = "YOUR_DEEPINFRA_API_KEY";
const modelName = "ProsusAI/finbert";

const misc = async () => {
  const model = new TextClassification(apiKey);

  const body = {
    input:
      "DeepInfra emerges from stealth with $8M to make running AI inferences more affordable",
  };

  const { results } = await model.generate(body);
  console.log(results);
};
```

## Contributors

[Oguz Vuruskaner](https://github.com/ovuruska)

[Iskren Ivov Chernev](https://github.com/ichernev)

## Contributing

Please read [CONTRIBUTING.md](CONTRIBUTING.md) for details on our code of conduct, and the process for submitting pull
requests to us.

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

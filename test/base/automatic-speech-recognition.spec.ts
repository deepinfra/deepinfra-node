const postMock = jest
  .fn()
  .mockResolvedValue({ data: { transcription: "example text" } });

import { ROOT_URL } from "@/lib/constants/client";
import { AutomaticSpeechRecognition } from "@/index";
import FormData from "form-data";
import { PassThrough } from "stream";

jest.mock("axios", () => {
  const mockAxiosInstance = {
    post: postMock,
    get: jest.fn().mockResolvedValue({ data: {} }),
  };
  return {
    get: jest.fn(() => mockAxiosInstance),
    create: jest.fn(() => mockAxiosInstance),
  };
});

describe("AutomaticSpeechRecognition", () => {
  const modelName = "openai/whisper-large";
  const apiKey = "your-api-key";
  let model: AutomaticSpeechRecognition;

  beforeAll(() => {
    model = new AutomaticSpeechRecognition(modelName, apiKey);
  });

  it("should create a new instance", () => {
    expect(model).toBeInstanceOf(AutomaticSpeechRecognition);
  });

  it("should send a request to correct URL", async () => {
    const response = await model.generate({
      audio: "test/assets/audio.mp3",
    });

    expect(response).toBeDefined();
    expect(postMock).toHaveBeenCalledWith(
      `${ROOT_URL}${modelName}`,
      expect.any(FormData),
      expect.objectContaining({
        headers: expect.objectContaining({
          "content-type": expect.stringMatching(/multipart\/form-data/),
        }),
      }),
    );
  });

  it("should send string fields without JSON quotes", async () => {
    await model.generate({
      audio: Buffer.from("audio"),
      language: "en",
      task: "translate",
      temperature: 0.2,
      condition_on_previous_text: false,
    });

    const formData: FormData = postMock.mock.lastCall[1];
    const chunks: Buffer[] = [];
    for await (const chunk of formData.pipe(new PassThrough())) {
      chunks.push(Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks).toString();
    const field = (name: string) =>
      body.match(new RegExp(`name="${name}"\\r\\n\\r\\n(.*)\\r\\n`))?.[1];
    expect(field("language")).toBe("en");
    expect(field("task")).toBe("translate");
    expect(field("temperature")).toBe("0.2");
    expect(field("condition_on_previous_text")).toBe("false");
  });
});

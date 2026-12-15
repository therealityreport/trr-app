import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as analyze } from "@/app/api/design-docs/analyze-image/route";
import { POST as generate } from "@/app/api/design-docs/generate-image/route";
import { requireAdmin } from "@/lib/server/auth";

vi.mock("@/lib/server/auth", () => ({ requireAdmin: vi.fn() }));
const gateway = vi.fn();
const request = (body: object) => new NextRequest("https://example.test", {
  method: "POST", body: JSON.stringify(body),
});

beforeEach(() => {
  vi.stubEnv("AI_GATEWAY_API_KEY", "synthetic");
  vi.stubGlobal("fetch", gateway);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  ["gemini-flash", "google/gemini-3.1-flash-image", "chat/completions"],
  ["gemini-pro", "google/gemini-3-pro-image", "chat/completions"],
  ["gpt-image", "openai/gpt-image-2", "images/generations"],
])("routes %s through the gateway", async (model, id, endpoint) => {
  const imageUrl = "data:image/png;base64,YQ==";
  gateway.mockResolvedValue(Response.json(model === "gpt-image"
    ? { data: [{ b64_json: "YQ==" }] }
    : { choices: [{ message: { images: [{ image_url: { url: imageUrl } }] } }] }));
  const res = await generate(request({ model, prompt: "test" }));
  expect(await res.json()).toEqual({ model, prompt: "test", imageUrl });
  const [url, init] = gateway.mock.calls[0];
  expect(url).toBe("https://ai-gateway.vercel.sh/v1/" + endpoint);
  expect(init.headers.Authorization).toBe("Bearer synthetic");
  expect(JSON.parse(init.body).model).toBe(id);
});

it.each(["image/png", "image/svg+xml"])("analyzes %s", async mime => {
  gateway.mockResolvedValue(Response.json({ choices: [{ message: { content: "result" } }] }));
  const imageBase64 = "data:" + mime + ";base64,YQ==";
  expect(await (await analyze(request({ imageBase64 }))).json()).toEqual({ prompt: "result" });
  const [url, init] = gateway.mock.calls[0];
  expect(url).toBe("https://ai-gateway.vercel.sh/v1/chat/completions");
  const body = JSON.parse(init.body);
  expect(body.model).toBe("google/gemini-2.5-flash");
  const content = body.messages[0].content;
  if (mime === "image/png") expect(content[1].image_url.url).toBe(imageBase64);
  else expect(content).toContain("SVG source");
});

it("blocks unauthorized use and fails closed without the gateway key", async () => {
  vi.mocked(requireAdmin).mockRejectedValueOnce(new Error("forbidden"));
  expect((await generate(request({}))).status).toBe(403);
  vi.stubEnv("AI_GATEWAY_API_KEY", "");
  vi.stubEnv("OPENAI_API_KEY", "ignored");
  expect((await generate(request({model:"gpt-image",prompt:"test"}))).status).toBe(500);
  expect(gateway).not.toHaveBeenCalled();
});

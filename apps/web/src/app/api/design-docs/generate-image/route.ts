import { NextRequest, NextResponse } from "next/server";

import { requestAiGateway } from "@/lib/server/design-docs/ai-gateway";
import { requireAdmin } from "@/lib/server/auth";
import {
  type GeminiModelVariant,
  resolveGeminiImageModel,
} from "@/lib/server/design-docs/gemini-image-model";

/* ------------------------------------------------------------------ */
/*  Design Docs — AI Image Generation API                              */
/*  Generates icons/illustrations via Gemini or GPT image models       */
/* ------------------------------------------------------------------ */

type ModelId =
  | "gemini-flash"
  | "gemini-pro"
  | "gpt-image";

interface GenerateRequest {
  prompt: string;
  model: ModelId;
  size?: string;
}

async function generateWithGemini(
  prompt: string,
  modelVariant: GeminiModelVariant,
): Promise<string> {
  const model = resolveGeminiImageModel(modelVariant);

  const data = await requestAiGateway("chat/completions", {
    model: model.startsWith("google/") ? model : `google/${model}`,
    messages: [{ role: "user", content: prompt }],
    modalities: ["text", "image"],
  });
  const url = data.choices?.[0]?.message?.images?.[0]?.image_url?.url;
  if (typeof url !== "string" || !url.startsWith("data:image/")) {
    throw new Error("No image in Gemini response");
  }
  return url;
}

async function generateWithGPT(prompt: string): Promise<string> {
  const data = await requestAiGateway("images/generations", {
    model: "openai/gpt-image-2",
    prompt,
    n: 1,
    size: "1024x1024",
    quality: "medium",
  });
  const b64 = data.data?.[0]?.b64_json;
  if (b64) {
    return `data:image/png;base64,${b64}`;
  }

  const url = data.data?.[0]?.url;
  if (url) return url;

  throw new Error("No image in GPT response");
}

function adminErrorStatus(error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown error";
  if (message === "unauthorized") return 401;
  if (message === "forbidden") return 403;
  return 500;
}

export async function POST(req: NextRequest) {
  try {
    await requireAdmin(req);

    const body = (await req.json()) as GenerateRequest;
    const { prompt, model } = body;

    if (!prompt || !model) {
      return NextResponse.json(
        { error: "prompt and model are required" },
        { status: 400 },
      );
    }

    let imageUrl: string;

    switch (model) {
      case "gemini-flash":
        imageUrl = await generateWithGemini(prompt, "flash");
        break;

      case "gemini-pro":
        imageUrl = await generateWithGemini(prompt, "pro");
        break;

      case "gpt-image":
        imageUrl = await generateWithGPT(prompt);
        break;

      default:
        return NextResponse.json(
          { error: `Unknown model: ${model}` },
          { status: 400 },
        );
    }

    return NextResponse.json({ imageUrl, model, prompt });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("[design-docs/generate-image]", message);
    return NextResponse.json({ error: message }, { status: adminErrorStatus(err) });
  }
}

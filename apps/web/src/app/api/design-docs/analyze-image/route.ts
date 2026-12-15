import { NextRequest, NextResponse } from "next/server";

import { requestAiGateway } from "@/lib/server/design-docs/ai-gateway";
import { requireAdmin } from "@/lib/server/auth";
import { fetchSafeImage, MAX_IMAGE_BYTES, SafeImageFetchError } from "@/lib/server/safe-image-fetch";

export const runtime = "nodejs";

/* ------------------------------------------------------------------ */
/*  Design Docs — Gemini Image Understanding API                       */
/*  Analyzes a reference image and returns a detailed recreation prompt */
/* ------------------------------------------------------------------ */

const SYSTEM_PROMPT =
  "You are a design system analyst. Describe this image in precise detail suitable as a prompt for an AI image generator. Include: exact art style (flat, 3D, sketch, etc.), composition and layout, all colors with hex values where identifiable, shapes and geometric elements, textures and gradients, typography style if present, mood and atmosphere, and any distinctive design elements. Be specific enough that another AI model could recreate this image faithfully. Output ONLY the prompt text, no preamble.";

interface AnalyzeRequest {
  imageUrl?: string;
  imageBase64?: string;
}

/**
 * Fetch an image URL and return its base64 representation + mime type.
 */
async function fetchImageAsBase64(
  url: string,
): Promise<{ base64: string; mimeType: string }> {
  const res = await fetchSafeImage(url);
  const mimeType = res.contentType.split(";")[0].trim().toLowerCase();
  const base64 = Buffer.from(res.bytes).toString("base64");
  return { base64, mimeType };
}

/**
 * Parse a data URL (data:image/png;base64,...) into base64 and mime type.
 */
function parseDataUrl(dataUrl: string): { base64: string; mimeType: string } {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    if (Buffer.byteLength(dataUrl, "base64") > MAX_IMAGE_BYTES) {
      throw new Error("Image exceeds size limit");
    }
    return { base64: dataUrl, mimeType: "image/png" };
  }
  if (!match[1].toLowerCase().startsWith("image/")) {
    throw new Error("imageBase64 must contain image data");
  }
  if (Buffer.byteLength(match[2], "base64") > MAX_IMAGE_BYTES) {
    throw new Error("Image exceeds size limit");
  }
  return { base64: match[2], mimeType: match[1] };
}

function adminErrorStatus(error: unknown) {
  if (error instanceof SafeImageFetchError) return error.status;
  const message = error instanceof Error ? error.message : "Unknown error";
  if (message === "unauthorized") return 401;
  if (message === "forbidden") return 403;
  if (
    message.includes("not allowed") ||
    message.includes("valid absolute URL") ||
    message.includes("Only http/https") ||
    message.includes("redirected")
  ) {
    return 400;
  }
  if (message.includes("exceeds size limit")) return 413;
  if (message.includes("did not return an image") || message.includes("must contain image data")) return 415;
  return 500;
}

export async function POST(req: NextRequest) {
  try {
    await requireAdmin(req);

    const body = (await req.json()) as AnalyzeRequest;
    const { imageUrl, imageBase64 } = body;

    if (!imageUrl && !imageBase64) {
      return NextResponse.json(
        { error: "imageUrl or imageBase64 is required" },
        { status: 400 },
      );
    }

    const { base64, mimeType } = imageBase64
      ? parseDataUrl(imageBase64)
      : await fetchImageAsBase64(imageUrl!);
    const content = mimeType === "image/svg+xml"
      ? `${SYSTEM_PROMPT}\n\nSVG source:\n${Buffer.from(base64, "base64").toString("utf-8")}`
      : [
          { type: "text", text: SYSTEM_PROMPT },
          { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64}` } },
        ];
    const data = await requestAiGateway("chat/completions", {
      model: "google/gemini-2.5-flash",
      messages: [{ role: "user", content }],
      temperature: 0.3,
      max_tokens: 2048,
    });
    const prompt = data.choices?.[0]?.message?.content;
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("No analysis returned");
    return NextResponse.json({ prompt: prompt.trim() });
  } catch (err) {
    const status = adminErrorStatus(err);
    const message = err instanceof SafeImageFetchError || status === 401 || status === 403 || status === 413 || status === 415
      ? (err as Error).message : "Image analysis failed";
    console.error("[design-docs/analyze-image]", message);
    return NextResponse.json({ error: message }, { status: adminErrorStatus(err) });
  }
}

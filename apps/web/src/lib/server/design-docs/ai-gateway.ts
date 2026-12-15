import "server-only";

export async function requestAiGateway(
  endpoint: "chat/completions" | "images/generations",
  body: Record<string, unknown>,
) {
  const key = process.env.AI_GATEWAY_API_KEY?.trim();
  if (!key) throw new Error("AI_GATEWAY_API_KEY not configured");
  const response = await fetch(`https://ai-gateway.vercel.sh/v1/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`AI Gateway request failed (${response.status})`);
  return response.json();
}

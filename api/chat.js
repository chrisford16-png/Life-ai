// LIFE AI server-side chat endpoint for Vercel.
// Keep OPENAI_API_KEY in Vercel Environment Variables only.
// This per-instance rate guard is a prototype safeguard, not a shared production limiter.

const WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 12;
const MAX_BODY_BYTES = 24000;
const requestCounts = new Map();

function send(res, status, payload) {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json(payload);
}

function isAllowed(ip) {
  const now = Date.now();
  const previous = requestCounts.get(ip);
  if (!previous || now - previous.startedAt >= WINDOW_MS) {
    requestCounts.set(ip, { startedAt: now, count: 1 });
    return true;
  }
  if (previous.count >= MAX_REQUESTS_PER_WINDOW) return false;
  previous.count += 1;
  if (requestCounts.size > 2000) {
    for (const [key, value] of requestCounts) {
      if (now - value.startedAt >= WINDOW_MS) requestCounts.delete(key);
    }
  }
  return true;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { error: "Use POST to send a chat message." });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); }
    catch { return send(res, 400, { error: "The request was not valid JSON." }); }
  }

  if (!body || typeof body !== "object" ||
      Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_BODY_BYTES) {
    return send(res, 413, { error: "This message is too large or invalid." });
  }

  if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 12) {
    return send(res, 400, { error: "Send between 1 and 12 recent chat messages." });
  }

  const messages = [];
  let total = 0;
  for (const item of body.messages) {
    if (!item || !["user", "assistant"].includes(item.role) || typeof item.content !== "string") {
      return send(res, 400, { error: "One of the chat messages was invalid." });
    }
    const content = item.content.trim();
    if (!content || content.length > 6000) {
      return send(res, 400, { error: "Each message must contain 1 to 6,000 characters." });
    }
    total += content.length;
    if (total > 18000) return send(res, 413, { error: "This conversation is too long. Start a new chat." });
    messages.push({ role: item.role, content });
  }

  if (messages[messages.length - 1].role !== "user") {
    return send(res, 400, { error: "The most recent message must be from you." });
  }

  const ip = String(req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || "unknown")
    .split(",")[0].trim().slice(0, 64);
  if (!isAllowed(ip)) {
    return send(res, 429, { error: "Please wait a few minutes before sending more messages." });
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return send(res, 503, { error: "The AI service is not configured. Add OPENAI_API_KEY in Vercel and redeploy." });
  }

  try {
    const upstream = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
        instructions: "You are LIFE AI, a practical and friendly everyday assistant. Help people plan, learn, brainstorm, organize tasks, and solve everyday problems. Be clear, respectful, encouraging, and honest. Explain unfamiliar terms simply. Never claim to have taken actions you have not taken or present guesses as verified facts. For medical, legal, financial, or safety topics, provide careful general information and encourage qualified help when appropriate. Keep answers focused and useful.",
        input: messages,
        max_output_tokens: 900,
        store: false
      }),
      signal: AbortSignal.timeout(25000)
    });

    const result = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 403) {
        return send(res, 503, { error: "The AI provider rejected the server key. Check the API key and account access in Vercel." });
      }
      if (upstream.status === 429) {
        return send(res, 429, { error: "The AI service is rate-limited or its spending limit may have been reached. Please try later." });
      }
      return send(res, 502, { error: "The AI provider could not complete that request. Please try again shortly." });
    }

    const reply = Array.isArray(result.output)
      ? result.output.flatMap(item => Array.isArray(item.content) ? item.content : [])
          .filter(part => part.type === "output_text" && typeof part.text === "string")
          .map(part => part.text).join("\n").trim()
      : "";

    if (!reply) return send(res, 502, { error: "LIFE AI received an empty answer. Please try again." });
    return send(res, 200, { reply });
  } catch (error) {
    if (error && error.name === "TimeoutError") {
      return send(res, 504, { error: "That request took too long. Please try again." });
    }
    return send(res, 502, { error: "LIFE AI could not reach the AI service. Please try again shortly." });
  }
};

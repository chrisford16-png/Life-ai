// LIFE AI server-side chat endpoint for Vercel.
// Keep GEMINI_API_KEY in Vercel Environment Variables only.
// This per-instance rate guard is a prototype safeguard, not a shared production limiter.

const WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 12;
const MAX_BODY_BYTES = 24000;
const requestCounts = new Map();

const SYSTEM_INSTRUCTION = "You are LIFE AI, a practical and friendly everyday assistant. Help people plan, learn, brainstorm, organize tasks, and solve everyday problems. Be clear, respectful, encouraging, and honest. Explain unfamiliar terms simply. Never claim to have taken actions you have not taken or present guesses as verified facts. For medical, legal, financial, or safety topics, provide careful general information and encourage qualified help when appropriate. Keep answers focused and useful.";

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

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return send(res, 503, { error: "The AI service is not configured. Add GEMINI_API_KEY in Vercel and redeploy." });
  }

  try {
    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents: messages.map(item => ({
          role: item.role === "assistant" ? "model" : "user",
          parts: [{ text: item.content }]
        })),
        generationConfig: { maxOutputTokens: 900 }
      }),
      signal: AbortSignal.timeout(25000)
    });

    const result = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 403) {
        return send(res, 503, { error: "Google AI rejected the server key. Check the Gemini API key and project access in Vercel." });
      }
      if (upstream.status === 429) {
        return send(res, 429, { error: "The free AI usage limit has been reached for now. Please wait and try again later." });
      }
      return send(res, 502, { error: "The AI provider could not complete that request. Please try again shortly." });
    }

    const reply = Array.isArray(result.candidates)
      ? result.candidates.flatMap(candidate =>
          candidate && candidate.content && Array.isArray(candidate.content.parts)
            ? candidate.content.parts : [])
          .filter(part => typeof part.text === "string")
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

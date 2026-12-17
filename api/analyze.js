// api/analyze.js — Secure Gemini Vision & Sketch-to-3D Blueprint Endpoint for Vercel
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 20;
const rateMap = new Map();

function allowRequest(ip) {
  const now = Date.now();
  const entry = rateMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateMap.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (entry.count >= RATE_MAX_REQ) return false;
  entry.count += 1;
  return true;
}

function parseAiJson(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const cleaned = raw.replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function callGeminiModel({ apiKey, modelName, prompt, mimeType, imageBase64, signal }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    signal,
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            { inlineData: { mimeType, data: imageBase64 } }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.35,
        maxOutputTokens: 650,
        responseMimeType: "application/json"
      }
    })
  });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }

  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  if (!allowRequest(ip)) {
    return res.status(429).json({ success: false, error: "Too many AI requests. Please wait a minute." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({
      success: false,
      error: "GEMINI_API_KEY is not configured. Add it in Vercel Project Settings -> Environment Variables."
    });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const { imageBase64, mimeType, mode } = body;

    const allowedTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
    if (!allowedTypes.has(mimeType)) {
      return res.status(400).json({ success: false, error: "Unsupported image format." });
    }
    if (typeof imageBase64 !== "string" || imageBase64.length < 100 || imageBase64.length > 4_000_000) {
      return res.status(400).json({ success: false, error: "Invalid or oversized drawing image (max ~3MB)." });
    }

    const primaryModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
    const is3dMode = mode === "sketch_to_3d";

    const prompt = [
      "You are ASVIRO, a friendly, futuristic creative AI assistant inside a live air-drawing and 3D modeling studio.",
      "Examine the user's sketch image carefully. Be honest about uncertainty—never pretend to recognize an ambiguous or incomplete scribble with false certainty.",
      is3dMode
        ? "Focus on decomposing the sketch into clear 3D geometry, proportions, parts, and surface materials suitable for 3D generation."
        : "Provide helpful sketch recognition, alternative interpretations, incomplete-sketch observations, and step-by-step guidance.",
      "Respond ONLY with a valid JSON object matching this exact schema:",
      "{",
      '  "object": "Primary recognized object (or Unclear Sketch if ambiguous)",',
      '  "category": "Animal | Object | Shape | Vehicle | Fruit | Nature | Architecture | Character | Abstract",',
      '  "explanation": "Concise 1-2 sentence explanation of the visual forms in the sketch.",',
      '  "confidence": 0.0 to 1.0,',
      '  "mood": "happy | confused",',
      '  "reply": "Warm, natural 1-2 sentence ASVIRO companion dialogue reacting to the drawing.",',
      '  "suggestion": "One concise creative improvement idea.",',
      '  "incompleteHint": "What appears unfinished or could complete the sketch (or empty string if complete).",',
      '  "interpretations": [ { "label": "Top guess", "confidence": 0.8 }, { "label": "Second possibility", "confidence": 0.2 } ],',
      '  "creativeSuggestions": [ "Actionable improvement 1", "Actionable improvement 2" ],',
      '  "stepByStep": [ "Step 1: ...", "Step 2: ...", "Step 3: ..." ],',
      '  "visualStructure": "Structural 3D breakdown of main body, sub-parts, symmetry, and proportions.",',
      '  "prompt3d": "Clean, detailed 3D asset generation prompt describing the object in 3D space."',
      "}"
    ].join("\n");

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20_000);

    let gRes = await callGeminiModel({
      apiKey,
      modelName: primaryModel,
      prompt,
      mimeType,
      imageBase64,
      signal: controller.signal
    });

    // Fallback to gemini-2.5-flash if configured model is unavailable for this API key
    if ((gRes.status === 404 || gRes.status === 400) && primaryModel !== "gemini-2.5-flash") {
      gRes = await callGeminiModel({
        apiKey,
        modelName: "gemini-2.5-flash",
        prompt,
        mimeType,
        imageBase64,
        signal: controller.signal
      });
    }
    clearTimeout(timeoutId);

    if (!gRes.ok) {
      if (gRes.status === 429) {
        return res.status(429).json({ success: false, error: "Gemini API rate limit reached. Try again shortly." });
      }
      const errBody = await gRes.json().catch(() => ({}));
      const detail = errBody?.error?.message ? `: ${errBody.error.message}` : "";
      return res.status(502).json({ success: false, error: `Gemini API error (${gRes.status})${detail}` });
    }

    const payload = await gRes.json();
    const rawText = payload?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = parseAiJson(rawText);

    if (!parsed || typeof parsed.object !== "string") {
      return res.status(502).json({ success: false, error: "AI returned an invalid response format. Please retry." });
    }

    const confidence = Math.min(1, Math.max(0, Number(parsed.confidence) || 0.5));
    const isUnclear = confidence < 0.45 || parsed.mood === "confused" || parsed.object.toLowerCase().includes("unclear");

    const interpretations = Array.isArray(parsed.interpretations)
      ? parsed.interpretations.slice(0, 3).map((item) => ({
          label: String(item?.label || "").slice(0, 48),
          confidence: Math.min(1, Math.max(0, Number(item?.confidence) || 0))
        })).filter((x) => x.label)
      : [{ label: parsed.object.slice(0, 48), confidence }];

    const creativeSuggestions = Array.isArray(parsed.creativeSuggestions)
      ? parsed.creativeSuggestions.slice(0, 3).map((s) => String(s).slice(0, 140)).filter(Boolean)
      : [];

    const stepByStep = Array.isArray(parsed.stepByStep)
      ? parsed.stepByStep.slice(0, 4).map((s) => String(s).slice(0, 140)).filter(Boolean)
      : [];

    return res.status(200).json({
      success: true,
      object: parsed.object.slice(0, 60),
      category: String(parsed.category || "Sketch").slice(0, 32),
      explanation: String(parsed.explanation || "A hand-drawn air sketch.").slice(0, 300),
      confidence: Number(confidence.toFixed(2)),
      mood: isUnclear ? "confused" : "happy",
      reply: String(parsed.reply || `I see a ${parsed.object}! Great air sketching!`).slice(0, 280),
      suggestion: String(parsed.suggestion || "Try adding more details or colors!").slice(0, 180),
      incompleteHint: String(parsed.incompleteHint || "").slice(0, 180),
      interpretations,
      creativeSuggestions,
      stepByStep,
      visualStructure: String(parsed.visualStructure || parsed.explanation || "").slice(0, 280),
      prompt3d: String(parsed.prompt3d || `A detailed 3D studio model of ${parsed.object}`).slice(0, 320)
    });
  } catch (err) {
    if (err.name === "AbortError") {
      return res.status(504).json({ success: false, error: "AI request timed out. Please try again." });
    }
    return res.status(500).json({ success: false, error: "Server error while analyzing drawing." });
  }
}

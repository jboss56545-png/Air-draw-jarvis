// api/generate-3d.js — Configurable Sketch-to-3D Serverless Adapter (Meshy API v2 & Tripo3D API v3)
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 30;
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

// Strict HTTPS allowlist for external 3D model URLs (prevents SSRF)
const ALLOWED_MODEL_HOSTS = [
  "assets.meshy.ai",
  "api.meshy.ai",
  "tripo-data.rg1.data.tripo3d.com",
  "tripo-data.us-west-2.amazonaws.com"
];

function isValidExternalModelUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length > 2048) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (ALLOWED_MODEL_HOSTS.includes(host)) return true;
    if (host.endsWith(".meshy.ai") || host.endsWith(".tripo3d.ai") || host.endsWith(".tripo3d.com")) return true;
    if (host.endsWith(".amazonaws.com") || host.endsWith(".cloudfront.net") || host.endsWith(".r2.cloudflarestorage.com")) return true;
    return false;
  } catch {
    return false;
  }
}

function resolveActiveProvider(preferred) {
  const pref = String(preferred || process.env.MODEL_3D_PROVIDER || "auto").toLowerCase();
  const hasMeshy = Boolean(process.env.MESHY_API_KEY);
  const hasTripo = Boolean(process.env.TRIPO_API_KEY);

  if (pref === "meshy" && hasMeshy) return "meshy";
  if (pref === "tripo" && hasTripo) return "tripo";
  if (hasMeshy) return "meshy";
  if (hasTripo) return "tripo";
  return null;
}

// ---------------------------------------------------------------------------
// MESHY API v2 ADAPTER
// ---------------------------------------------------------------------------
async function createMeshyTask({ mode, prompt, imageBase64, shouldTexture }) {
  const apiKey = process.env.MESHY_API_KEY;
  const aiModel = process.env.MESHY_AI_MODEL || "latest";
  const textureModel = process.env.MESHY_TEXTURE_MODEL || "meshy-7";

  const isTextMode = mode === "text_to_3d" || !imageBase64;
  const endpoint = isTextMode
    ? "https://api.meshy.ai/openapi/v2/text-to-3d"
    : "https://api.meshy.ai/openapi/v2/image-to-3d";

  const payload = isTextMode
    ? {
        prompt: String(prompt || "3D creative sculpture").slice(0, 600),
        ai_model: aiModel,
        should_texture: Boolean(shouldTexture),
        ...(shouldTexture ? { texture_model: textureModel } : {}),
        target_formats: ["glb"]
      }
    : {
        image_url: `data:image/png;base64,${imageBase64}`,
        ai_model: aiModel,
        should_texture: Boolean(shouldTexture),
        ...(shouldTexture ? { texture_model: textureModel } : {}),
        target_formats: ["glb"]
      };

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.message || data?.error || `Meshy API error (${res.status})`);
  }

  const taskId = data.id || data.result;
  if (!taskId) throw new Error("Meshy API did not return a valid task ID.");
  return { taskId: String(taskId), provider: "meshy" };
}

async function getMeshyTaskStatus(taskId) {
  const apiKey = process.env.MESHY_API_KEY;
  const safeId = encodeURIComponent(String(taskId).trim());
  const res = await fetch(`https://api.meshy.ai/openapi/v2/tasks/${safeId}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}` }
  });

  const task = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(task?.message || `Meshy status error (${res.status})`);
  }

  const rawStatus = String(task.status || "PENDING").toUpperCase();
  const progress = Number(task.progress) || 0;
  const glbUrl = task?.output?.model_urls?.glb || task?.model_urls?.glb || "";

  if (rawStatus === "SUCCEEDED") {
    if (!isValidExternalModelUrl(glbUrl)) {
      return { status: "failed", progress: 100, error: "Provider completed task but returned an invalid GLB URL." };
    }
    return { status: "completed", progress: 100, modelUrl: glbUrl };
  }
  if (rawStatus === "FAILED" || rawStatus === "CANCELED") {
    return { status: "failed", progress, error: task?.task_error?.message || "3D task failed on Meshy." };
  }
  return {
    status: rawStatus === "IN_PROGRESS" ? "processing" : "pending",
    progress
  };
}

// ---------------------------------------------------------------------------
// TRIPO3D API v3 ADAPTER
// ---------------------------------------------------------------------------
async function createTripoTask({ mode, prompt, imageBase64, shouldTexture }) {
  const apiKey = process.env.TRIPO_API_KEY;
  const isTextMode = mode === "text_to_3d" || !imageBase64;
  const endpoint = isTextMode
    ? "https://openapi.tripo3d.ai/v3/generation/text-to-model"
    : "https://openapi.tripo3d.ai/v3/generation/image-to-model";

  const payload = isTextMode
    ? {
        prompt: String(prompt || "3D creative sculpture").slice(0, 600),
        texture: Boolean(shouldTexture)
      }
    : {
        file: { type: "png", data: imageBase64 },
        texture: Boolean(shouldTexture)
      };

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const json = await res.json().catch(() => ({}));
  const taskId = json?.data?.task_id || json?.task_id || json?.id;
  if (!res.ok || !taskId) {
    throw new Error(json?.message || `Tripo3D API error (${res.status})`);
  }
  return { taskId: String(taskId), provider: "tripo" };
}

async function getTripoTaskStatus(taskId) {
  const apiKey = process.env.TRIPO_API_KEY;
  const safeId = encodeURIComponent(String(taskId).trim());
  const res = await fetch(`https://openapi.tripo3d.ai/v3/tasks/${safeId}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}` }
  });

  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json?.message || `Tripo3D status error (${res.status})`);
  }

  const task = json?.data || json;
  const rawStatus = String(task.status || "queued").toLowerCase();
  const progress = Number(task.progress) || 0;
  const glbUrl = task?.output?.model_url || task?.output?.pbr_model || task?.output?.model || "";

  if (rawStatus === "success" || rawStatus === "succeeded") {
    if (!isValidExternalModelUrl(glbUrl)) {
      return { status: "failed", progress: 100, error: "Provider returned an invalid GLB model URL." };
    }
    return { status: "completed", progress: 100, modelUrl: glbUrl };
  }
  if (rawStatus === "failed" || rawStatus === "cancelled" || rawStatus === "banned") {
    return { status: "failed", progress, error: "3D generation failed on Tripo3D." };
  }
  return {
    status: rawStatus === "running" ? "processing" : "pending",
    progress
  };
}

// ---------------------------------------------------------------------------
// MAIN SERVERLESS HANDLER
// ---------------------------------------------------------------------------
export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }

  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  if (!allowRequest(ip)) {
    return res.status(429).json({ success: false, error: "Rate limit exceeded. Please wait briefly." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const action = String(body.action || "create");

    if (action === "proxy-model") {
      const { modelUrl } = body;
      if (!isValidExternalModelUrl(modelUrl)) {
        return res.status(400).json({ success: false, error: "Untrusted or invalid 3D model URL." });
      }
      const controller = new AbortController();
      const tId = setTimeout(() => controller.abort(), 25_000);
      const fileRes = await fetch(modelUrl, { signal: controller.signal });
      clearTimeout(tId);
      if (!fileRes.ok) {
        return res.status(502).json({ success: false, error: `Could not download GLB asset (${fileRes.status}).` });
      }
      const buf = Buffer.from(await fileRes.arrayBuffer());
      res.setHeader("Content-Type", "model/gltf-binary");
      res.setHeader("Cache-Control", "private, max-age=300");
      return res.status(200).send(buf);
    }

    const provider = resolveActiveProvider(body.provider);
    if (!provider) {
      return res.status(200).json({
        success: true,
        configured: false,
        setupInstructions:
          "No external 3D API key is configured. Add MESHY_API_KEY (from meshy.ai) or TRIPO_API_KEY (from tripo3d.ai) in Vercel Project Settings -> Environment Variables, then redeploy. You can use Local Procedural 3D Preview right now."
      });
    }

    if (action === "create") {
      const { mode, prompt, imageBase64, shouldTexture = true } = body;
      if (imageBase64 && (typeof imageBase64 !== "string" || imageBase64.length > 4_000_000)) {
        return res.status(400).json({ success: false, error: "Sketch payload too large (max ~3MB)." });
      }
      const created =
        provider === "meshy"
          ? await createMeshyTask({ mode, prompt, imageBase64, shouldTexture })
          : await createTripoTask({ mode, prompt, imageBase64, shouldTexture });

      return res.status(200).json({
        success: true,
        configured: true,
        taskId: created.taskId,
        provider: created.provider,
        status: "pending"
      });
    }

    if (action === "status") {
      const { taskId } = body;
      if (!taskId || typeof taskId !== "string" || taskId.length > 128) {
        return res.status(400).json({ success: false, error: "Invalid taskId." });
      }
      const st =
        provider === "meshy"
          ? await getMeshyTaskStatus(taskId)
          : await getTripoTaskStatus(taskId);

      return res.status(200).json({
        success: true,
        configured: true,
        provider,
        ...st
      });
    }

    return res.status(400).json({ success: false, error: "Unsupported action." });
  } catch (err) {
    if (err.name === "AbortError") {
      return res.status(504).json({ success: false, error: "3D provider request timed out." });
    }
    return res.status(500).json({ success: false, error: err.message || "3D generation server error." });
  }
}

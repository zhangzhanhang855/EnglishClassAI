const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

// ============================================================================
// HARDCODED CONFIGURATION (在这里直接写死 6 个 API Key、模型名称与数据库地址)
// ============================================================================
const GRSAI_HOST = "https://grsai.dakka.com.cn";

const GRSAI_API_KEYS = [
  "sk-5fc6d55d80a64f4f8ee6f0676c20e0cc", // Group Channel 1
  "sk-d5b3683d32e441c7a9ac15c7c2514a6c", // Group Channel 2
  "sk-989f2e9dc18d4113b9966d97eab99fde", // Group Channel 3
  "sk-0c887eb2ba4748e28429587402daa7fe", // Group Channel 4
  "sk-86bf86afb1bb4898ba3c9914e872b9e5", // Group Channel 5
  "sk-2e263477ad3f4fa9b753964b7c1cccdc"  // Group Channel 6
];

const VISION_MODEL = "gpt-5.6-terra";          // 阶段一：识图提取作文 (/v1/chat/completions)
const IMAGE_MODEL = "gpt-image-2.6";    // 阶段二：生成未来城市 (/v1/draw/completions)
const IMAGE_ASPECT_RATIO = "1536x1024";
const IMAGE_QUALITY = "auto";

const MONGODB_URI = "mongodb+srv://jack855:CONGcong20121009@cluster0.3nurpy2.mongodb.net/";
const PORT = process.env.PORT || 3000;
// ============================================================================

const app = express();

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

const publicDir = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : __dirname;

app.use(express.static(publicDir));

// MongoDB Connection
mongoose.connect(MONGODB_URI)
  .then(() => console.log('[MongoDB] Connected successfully to Class 2047 Archive'))
  .catch(err => console.error('[MongoDB] Connection error:', err.message));

// Schema
const CommentSchema = new mongoose.Schema({
  author: { type: String, default: 'Visiting Teacher' },
  text: { type: String, required: true },
  createdAt: { type: Date, default: Date.now }
});

const VisionSchema = new mongoose.Schema({
  groupName: { type: String, required: true, default: 'Group 1' },
  cityTitle: { type: String, required: true, default: 'Future City 2047' },
  essayText: { type: String, required: true },
  keyElements: { type: [String], default: [] },
  imageDataUrl: { type: String, required: true },
  comments: { type: [CommentSchema], default: [] },
  createdAt: { type: Date, default: Date.now }
});

const Vision = mongoose.model('Vision', VisionSchema);

// ============================================================================
// 6-SLOT DEDICATED API KEY ALLOCATION ENGINE
// ============================================================================
const LEASE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes idle auto-release
let fallbackRoundRobin = 0;

let apiSlots = GRSAI_API_KEYS.map((key, idx) => ({
  slotIndex: idx,
  apiKey: key,
  clientId: null,
  lastSeen: 0
}));

function allocateSlotForClient(clientId) {
  const now = Date.now();
  if (!clientId) {
    const idx = fallbackRoundRobin++ % apiSlots.length;
    return apiSlots[idx];
  }

  // 1. Check if this iPad/tab already owns a slot
  const existing = apiSlots.find(s => s.clientId === clientId);
  if (existing) {
    existing.lastSeen = now;
    return existing;
  }

  // 2. Find first unassigned or expired slot
  const freeSlot = apiSlots.find(
    s => !s.clientId || (now - s.lastSeen > LEASE_TIMEOUT_MS)
  );
  if (freeSlot) {
    freeSlot.clientId = clientId;
    freeSlot.lastSeen = now;
    console.log(`[API Pool] Assigned Channel #${freeSlot.slotIndex + 1} to client ${clientId.slice(0, 8)}`);
    return freeSlot;
  }

  // 3. Fallback if more than 6 devices connect simultaneously
  const fallbackIdx = fallbackRoundRobin++ % apiSlots.length;
  return apiSlots[fallbackIdx];
}

function getApiKeyForClient(clientId) {
  const slot = allocateSlotForClient(clientId);
  return {
    apiKey: slot.apiKey,
    channelNumber: slot.slotIndex + 1
  };
}

// Allocate API Key Endpoint (Called automatically when student.html opens)
app.post('/api/allocate-key', (req, res) => {
  const { clientId } = req.body || {};
  const slot = allocateSlotForClient(clientId);
  res.json({
    success: true,
    channelNumber: slot.slotIndex + 1,
    totalChannels: apiSlots.length
  });
});

// Admin: Release all 6 API key locks
app.post('/api/admin/release-keys', (req, res) => {
  apiSlots.forEach(s => {
    s.clientId = null;
    s.lastSeen = 0;
  });
  fallbackRoundRobin = 0;
  console.log('[API Pool] All 6 API channels released by admin');
  res.json({ success: true });
});

// Lightweight in-memory response cache to protect 512MB RAM during 3s polling
let cachedVisionsPayload = null;
function invalidateCache() {
  cachedVisionsPayload = null;
}

// Health, Memory & API Channel Telemetry Endpoint
app.get('/api/health', (req, res) => {
  const mem = process.memoryUsage();
  const now = Date.now();
  const activeChannels = apiSlots.filter(
    s => s.clientId && (now - s.lastSeen <= LEASE_TIMEOUT_MS)
  ).length;

  res.json({
    status: 'ok',
    dbConnected: mongoose.connection.readyState === 1,
    apiPool: {
      active: activeChannels,
      total: apiSlots.length
    },
    memory: {
      rssMB: Math.round(mem.rss / 1024 / 1024),
      heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
      limitMB: 512
    }
  });
});

// Helper: Parse Stream / JSON response from /v1/draw/completions
function extractDrawResultFromStreamText(rawText) {
  const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let lastValidPayload = null;

  for (const line of lines) {
    if (line === 'data: [DONE]' || line === '[DONE]') continue;
    const jsonStr = line.startsWith('data:') ? line.slice(5).trim() : line;
    try {
      const obj = JSON.parse(jsonStr);
      lastValidPayload = obj;
    } catch (e) {}
  }

  if (!lastValidPayload) {
    try {
      lastValidPayload = JSON.parse(rawText.trim());
    } catch (e) {
      throw new Error(`Unparseable draw response: ${rawText.slice(0, 160)}`);
    }
  }

  if (lastValidPayload.status === 'failed' || lastValidPayload.error) {
    throw new Error(
      lastValidPayload.failure_reason ||
      lastValidPayload.error?.message ||
      lastValidPayload.msg ||
      'Image generation failed on provider.'
    );
  }

  const candidateUrl =
    lastValidPayload?.results?.[0]?.url ||
    lastValidPayload?.data?.results?.[0]?.url ||
    lastValidPayload?.data?.[0]?.url ||
    lastValidPayload?.url ||
    '';

  const candidateB64 =
    lastValidPayload?.results?.[0]?.b64_json ||
    lastValidPayload?.data?.[0]?.b64_json ||
    lastValidPayload?.b64_json ||
    '';

  return { url: candidateUrl, b64: candidateB64 };
}

async function remoteUrlToDataUrl(imageUrl) {
  try {
    const imgResp = await fetch(imageUrl);
    if (!imgResp.ok) return imageUrl;
    const contentType = imgResp.headers.get('content-type') || 'image/png';
    const arrayBuf = await imgResp.arrayBuffer();
    const base64 = Buffer.from(arrayBuf).toString('base64');
    return `data:${contentType};base64,${base64}`;
  } catch (err) {
    return imageUrl;
  }
}

// ----------------------------------------------------------------------------
// PROMPT 1 PROXY: Extract student's English essay using dedicated API Key
// ----------------------------------------------------------------------------
app.post('/api/extract', async (req, res) => {
  try {
    const { imageDataUrl, clientId } = req.body;
    if (!imageDataUrl) {
      return res.status(400).json({ success: false, message: 'No image data received.' });
    }

    const { apiKey, channelNumber } = getApiKeyForClient(clientId);

    const ocrPrompt = `You are an expert English teacher assistant. Look carefully at this photo of a middle school student's notebook/worksheet containing a short 50-60 word English essay about their future city in 2047.
1. Transcribe the exact English essay written by the student accurately. Keep their authentic voice and predictions intact.
2. Create a short, inspiring 2-to-4-word title for their future city.
3. Extract 4 to 6 concrete visual elements mentioned in the essay (e.g., "flying cars", "glass skyscrapers", "underwater parks", "clean blue river").

Return ONLY valid JSON with no markdown fences in this exact format:
{
  "title": "City Title",
  "essay": "Transcribed English essay text...",
  "elements": ["element 1", "element 2", "element 3", "element 4"]
}`;

    const chatRes = await fetch(`${GRSAI_HOST}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: VISION_MODEL,
        temperature: 0.2,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: ocrPrompt },
              { type: 'image_url', image_url: { url: imageDataUrl } }
            ]
          }
        ]
      })
    });

    if (!chatRes.ok) {
      const errText = await chatRes.text();
      throw new Error(`[Ch.${channelNumber}] Vision Error (${chatRes.status}): ${errText.slice(0, 150)}`);
    }

    const data = await chatRes.json();
    const rawContent = data.choices?.[0]?.message?.content || '{}';
    const cleanedJson = rawContent.replace(/```json|```/gi, '').trim();
    const parsed = JSON.parse(cleanedJson);

    res.json({
      success: true,
      channelNumber,
      title: parsed.title || 'Future City 2047',
      essay: parsed.essay || '',
      elements: Array.isArray(parsed.elements) ? parsed.elements : []
    });
  } catch (error) {
    console.error('[Extract Error]', error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ----------------------------------------------------------------------------
// PROMPT 2 PROXY: /v1/draw/completions using dedicated API Key
// ----------------------------------------------------------------------------
app.post('/api/generate-city', async (req, res) => {
  try {
    const { cityTitle, essayText, keyElements, clientId } = req.body;
    if (!essayText) {
      return res.status(400).json({ success: false, message: 'Extracted essay text is required.' });
    }

    const { apiKey, channelNumber } = getApiKeyForClient(clientId);

    const elementsList = Array.isArray(keyElements) && keyElements.length
      ? keyElements.join(', ')
      : 'futuristic architecture, clean transport, eco parks';

    const drawPrompt = `A vibrant, optimistic, richly detailed architectural concept illustration of a futuristic city in the year 2047 titled "${cityTitle}", strictly depicting every single prediction from this student's description: "${essayText}". Key visual details that must appear clearly in the scene: ${elementsList}. Bright daylight atmosphere, luminous blue sky, clean sustainable technology, high visual clarity so students can spot every detail described in the text. No text, letters, or watermarks inside the image.`;

    const drawPayload = {
      model: IMAGE_MODEL,
      prompt: drawPrompt,
      aspectRatio: IMAGE_ASPECT_RATIO,
      quality: IMAGE_QUALITY,
      shutProgress: true
    };

    const drawRes = await fetch(`${GRSAI_HOST}/v1/draw/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(drawPayload)
    });

    if (!drawRes.ok) {
      const errText = await drawRes.text();
      throw new Error(`[Ch.${channelNumber}] Draw Error (${drawRes.status}): ${errText.slice(0, 150)}`);
    }

    const rawStreamText = await drawRes.text();
    const { url, b64 } = extractDrawResultFromStreamText(rawStreamText);

    let finalImageDataUrl = '';
    if (b64) {
      finalImageDataUrl = b64.startsWith('data:') ? b64 : `data:image/png;base64,${b64}`;
    } else if (url) {
      finalImageDataUrl = await remoteUrlToDataUrl(url);
    } else {
      throw new Error(`[Ch.${channelNumber}] Draw API completed but returned no image URL.`);
    }

    res.json({
      success: true,
      channelNumber,
      imageDataUrl: finalImageDataUrl
    });
  } catch (error) {
    console.error('[Generate City Error]', error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ----------------------------------------------------------------------------
// TEXT-ONLY AI CHAT PROXY (for prompt.txt mode)
// ----------------------------------------------------------------------------
app.post('/api/chat', async (req, res) => {
  try {
    const { messages, clientId } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ success: false, message: 'Messages array is required.' });
    }

    const { apiKey, channelNumber } = getApiKeyForClient(clientId);

    const chatRes = await fetch(`${GRSAI_HOST}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: VISION_MODEL,
        temperature: 0.7,
        messages
      })
    });

    if (!chatRes.ok) {
      const errText = await chatRes.text();
      throw new Error(`[Ch.${channelNumber}] Chat Error (${chatRes.status}): ${errText.slice(0, 150)}`);
    }

    const data = await chatRes.json();
    const reply = data.choices?.[0]?.message?.content || '';

    res.json({
      success: true,
      channelNumber,
      reply
    });
  } catch (error) {
    console.error('[Chat Error]', error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ----------------------------------------------------------------------------
// MongoDB Cloud Archive, Live Comments & Admin Management Routes
// ----------------------------------------------------------------------------
app.get('/api/visions', async (req, res) => {
  try {
    if (cachedVisionsPayload) {
      return res.json(cachedVisionsPayload);
    }
    const items = await Vision.find().sort({ createdAt: -1 }).limit(50).lean();
    cachedVisionsPayload = { success: true, data: items };
    res.json(cachedVisionsPayload);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/visions', async (req, res) => {
  try {
    const { groupName, cityTitle, essayText, keyElements, imageDataUrl } = req.body;
    if (!groupName || !groupName.trim()) {
      return res.status(400).json({ success: false, message: 'Group Name is required.' });
    }
    if (!essayText || !imageDataUrl) {
      return res.status(400).json({
        success: false,
        message: 'Both extracted essay text and generated artwork are required.'
      });
    }

    const record = await Vision.create({
      groupName: groupName.trim(),
      cityTitle: cityTitle || 'Future City 2047',
      essayText,
      keyElements: Array.isArray(keyElements) ? keyElements : [],
      imageDataUrl,
      comments: []
    });

    invalidateCache();
    res.status(201).json({ success: true, data: record });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/visions/:id/comments', async (req, res) => {
  try {
    const { author, text } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json({ success: false, message: 'Comment text cannot be empty.' });
    }

    const vision = await Vision.findById(req.params.id);
    if (!vision) {
      return res.status(404).json({ success: false, message: 'Submission not found.' });
    }

    vision.comments.push({
      author: (author && author.trim()) ? author.trim() : 'Visiting Teacher',
      text: text.trim(),
      createdAt: new Date()
    });

    await vision.save();
    invalidateCache();
    res.status(201).json({ success: true, data: vision });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.delete('/api/visions/:id', async (req, res) => {
  try {
    await Vision.findByIdAndDelete(req.params.id);
    invalidateCache();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.delete('/api/visions/:id/comments/:commentId', async (req, res) => {
  try {
    const vision = await Vision.findById(req.params.id);
    if (!vision) {
      return res.status(404).json({ success: false, message: 'Submission not found.' });
    }
    vision.comments = vision.comments.filter(
      c => String(c._id) !== String(req.params.commentId)
    );
    await vision.save();
    invalidateCache();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.delete('/api/visions', async (req, res) => {
  try {
    await Vision.deleteMany({});
    invalidateCache();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ----------------------------------------------------------------------------
// Four-Client HTML Routes
// ----------------------------------------------------------------------------
app.get(['/', '/screen'], (req, res) => {
  res.sendFile(path.join(publicDir, 'screen.html'));
});

app.get('/student', (req, res) => {
  res.sendFile(path.join(publicDir, 'student.html'));
});

app.get('/teacher', (req, res) => {
  res.sendFile(path.join(publicDir, 'teacher.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(publicDir, 'admin.html'));
});

app.listen(PORT, () => {
  console.log(`[Server] Gemini Tri-View Future City Studio running on port ${PORT}`);
});

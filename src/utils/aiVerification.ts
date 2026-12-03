import type { AiPhotoVerification } from '../types';

const GEMINI_API_KEY = import.meta.env.VITE_GEMINI_API_KEY as string | undefined;

const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
  'gemini-3-flash-preview',
];

interface ExtractedImageData {
  mimeType: string;
  base64Data: string;
}

/**
 * Converts a data URL or remote HTTP image URL into raw base64 + mimeType for Gemini Vision API.
 */
async function extractBase64FromImage(photoUrl: string): Promise<ExtractedImageData> {
  if (photoUrl.startsWith('data:')) {
    const match = photoUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
      throw new Error('Invalid base64 image data URL');
    }
    return {
      mimeType: match[1] || 'image/jpeg',
      base64Data: match[2],
    };
  }

  // Remote URL (e.g., preset demo photo)
  const response = await fetch(photoUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch image (${response.status})`);
  }
  const blob = await response.blob();
  const mimeType = blob.type || 'image/jpeg';

  const base64Data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('Failed to encode image as base64'));
      } else {
        resolve(result.slice(commaIdx + 1));
      }
    };
    reader.onerror = () => reject(new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });

  return { mimeType, base64Data };
}

/**
 * Parses Gemini's JSON response safely even if wrapped in markdown fences.
 */
function parseGeminiJson(text: string): {
  isRealGarbage?: boolean;
  confidence?: number;
  reason?: string;
} {
  const cleaned = text
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  return JSON.parse(cleaned);
}

/**
 * Analyzes a submitted spot photo using Google Gemini Vision API to determine
 * whether it depicts real outdoor/public garbage or is fake/unrelated.
 */
export async function verifyGarbagePhoto(photoUrl: string): Promise<AiPhotoVerification> {
  const checkedAt = new Date().toISOString();

  if (!GEMINI_API_KEY || GEMINI_API_KEY === 'your_gemini_api_key_here') {
    return {
      status: 'unverified',
      isRealGarbage: true,
      confidence: 0,
      reason: 'AI key not configured — posted without AI verification.',
      checkedAt,
    };
  }

  let imageData: ExtractedImageData;
  try {
    imageData = await extractBase64FromImage(photoUrl);
  } catch (err) {
    console.warn('Could not read image for AI check:', err);
    return {
      status: 'unverified',
      isRealGarbage: true,
      confidence: 0,
      reason: 'Could not read image data for AI scan.',
      checkedAt,
    };
  }

  const prompt = `You are an environmental waste verification AI for EcoScan, a civic cleanup app.
Inspect this image carefully and decide whether it shows REAL garbage, litter, trash, dumped waste, or a polluted/dirty spot that needs cleaning.

Rules:
- Return isRealGarbage: true if you clearly see litter, plastic bottles, wrappers, trash bags, overflowing bins, debris, or dumped waste.
- Return isRealGarbage: false if the image is a selfie/portrait, clean park/room with no litter, blank wall, screenshot, meme, text, cartoon, or unrelated object.
- Give a confidence score from 0 to 100.
- Give a short, clear 1-sentence reason (max 18 words) explaining what you see.

Respond ONLY with valid JSON matching:
{"isRealGarbage": boolean, "confidence": number, "reason": string}`;

  let lastError: unknown = null;

  for (const model of GEMINI_MODELS) {
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
        GEMINI_API_KEY
      )}`;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                {
                  inline_data: {
                    mime_type: imageData.mimeType,
                    data: imageData.base64Data,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        lastError = new Error(`Gemini API ${model} returned ${res.status}: ${errText}`);
        // If model not found (404) or temporarily busy (503/429), try next fallback model
        if (res.status === 404 || res.status === 503 || res.status === 429) continue;
        // On auth/bad-request errors, break out gracefully
        break;
      }

      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        lastError = new Error('Empty response from Gemini');
        continue;
      }

      const parsed = parseGeminiJson(rawText);
      const isReal = Boolean(parsed.isRealGarbage);
      const confidence = Math.max(
        0,
        Math.min(100, Math.round(Number(parsed.confidence) || 85))
      );
      const reason =
        typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim()
          : isReal
          ? 'Visible litter or waste detected in the photo.'
          : 'No real garbage or litter detected in the photo.';

      return {
        status: isReal ? 'verified' : 'fake',
        isRealGarbage: isReal,
        confidence,
        reason,
        checkedAt,
        model,
      };
    } catch (err) {
      lastError = err;
    }
  }

  console.warn('Gemini AI verification fallback:', lastError);
  return {
    status: 'unverified',
    isRealGarbage: true,
    confidence: 0,
    reason: 'AI service temporarily busy — posted without AI verification.',
    checkedAt,
  };
}

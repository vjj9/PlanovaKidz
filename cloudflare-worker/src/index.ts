/**
 * Planova Kidz — Live Family Calendar Cloudflare Worker (100% Free Tier)
 *
 * Provides a permanent, always-on `webcal://` and `https://` iCalendar (.ics) feed
 * backed by Cloudflare KV so Apple Calendar & Google Calendar automatically refresh
 * whenever the child's weekly schedule changes in the app.
 */

export interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface Env {
  CALENDARS: KVNamespace;
  GEMINI_API_KEY?: string;
}

interface PlanSlot {
  time?: string;
  duration?: string;
  activity?: string;
  type?: string;
}

interface DayPlan {
  day?: string;
  slots?: PlanSlot[];
}

interface StoredCalendarData {
  feedId: string;
  writeTokenHash: string;
  kidName: string;
  plan: { days: DayPlan[] };
  updatedAt: string;
  timezoneOffset: number; // JS getTimezoneOffset() minutes from UTC (e.g. 480 for UTC-8)
  timeZone?: string; // IANA timezone string (e.g. "America/Los_Angeles")
}

const DAYS_OF_WEEK = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const FEED_ID_REGEX = /^[a-zA-Z0-9_-]{6,64}$/;
const IANA_TZ_REGEX = /^[A-Za-z0-9_\/+-]{1,64}$/;
const MAX_BODY_BYTES = 100_000; // 100 KB limit for schedule sync payloads
const KV_TTL_SECONDS = 60 * 60 * 24 * 180; // 180 days (refreshed on every sync)
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const STORY_THEMES = [
  "a magical clock that can pause time",
  "a friendly dragon who loves baking cookies",
  "a pair of sneakers that can jump to the moon",
  "a tree that grows different kinds of candy",
  "a cat that can talk to birds",
  "a secret door under the bed that leads to a toy kingdom",
  "a cloud that rains lemonade",
  "a squirrel who is a world-class detective",
  "a robot that wants to learn how to dance",
  "a bicycle that can fly through the stars",
];

async function callGeminiRestWithRetry(
  apiKey: string,
  model: string,
  body: Record<string, unknown>,
  maxRetries = 2
): Promise<any> {
  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  let attempt = 0;

  while (true) {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
    });

    const data: any = await res.json().catch(() => ({}));
    if (res.ok) {
      return data;
    }

    const errMsg = String(data?.error?.message || `Gemini API error (${res.status})`);
    const isRetryable =
      res.status === 429 ||
      res.status === 500 ||
      res.status === 503 ||
      errMsg.includes("503") ||
      errMsg.includes("overloaded") ||
      errMsg.includes("DEADLINE_EXCEEDED") ||
      errMsg.includes("UNAVAILABLE");

    if (isRetryable && attempt < maxRetries) {
      attempt++;
      const delay = 1500 * Math.pow(2, attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }

    const err: any = new Error(errMsg);
    err.status = res.status;
    throw err;
  }
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Write-Token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResponse(
  body: unknown,
  request: Request,
  status = 200
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request),
    },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeICalText(value: string, maxLen = 200): string {
  return String(value ?? "")
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .trim()
    .slice(0, maxLen);
}

function sanitizeFilename(value: string): string {
  const cleaned = String(value ?? "planova")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "planova";
}

function parseTime12or24(timeStr: string): { hours: number; minutes: number } {
  if (!timeStr) return { hours: 9, minutes: 0 };
  const clean = String(timeStr).trim();
  const match12 = clean.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (match12) {
    let h = parseInt(match12[1], 10);
    const m = Math.min(59, Math.max(0, parseInt(match12[2], 10)));
    const period = match12[3].toUpperCase();
    if (period === "PM" && h < 12) h += 12;
    if (period === "AM" && h === 12) h = 0;
    return { hours: Math.min(23, Math.max(0, h)), minutes: m };
  }
  const match24 = clean.match(/(\d{1,2}):(\d{2})/);
  if (match24) {
    const h = Math.min(23, Math.max(0, parseInt(match24[1], 10)));
    const m = Math.min(59, Math.max(0, parseInt(match24[2], 10)));
    return { hours: h, minutes: m };
  }
  return { hours: 9, minutes: 0 };
}

function parseDurationMinutes(durStr: string): number {
  if (!durStr) return 30;
  let mins = 0;
  const hMatch = String(durStr).match(/(\d+(?:\.\d+)?)h/i);
  const mMatch = String(durStr).match(/(\d+(?:\.\d+)?)m/i);
  if (hMatch) mins += parseFloat(hMatch[1]) * 60;
  if (mMatch) mins += parseFloat(mMatch[1]);
  return mins > 0 && mins <= 720 ? Math.round(mins) : 30;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcStamp(d: Date): string {
  return (
    `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

function formatLocalDateTime(
  year: number,
  month1Based: number,
  day: number,
  hours: number,
  minutes: number
): string {
  return `${year}${pad2(month1Based)}${pad2(day)}T${pad2(hours)}${pad2(minutes)}00`;
}

function generateICS(data: StoredCalendarData): string {
  const kidName = escapeICalText(data.kidName || "Planova Kid", 60);
  const calName = `Planova: ${kidName}'s Schedule`;
  const lines: string[] = [];

  lines.push("BEGIN:VCALENDAR");
  lines.push("VERSION:2.0");
  lines.push("PRODID:-//Planova Kidz//Weekly Family Schedule//EN");
  lines.push("CALSCALE:GREGORIAN");
  lines.push("METHOD:PUBLISH");
  lines.push(`X-WR-CALNAME:${calName}`);
  lines.push("X-WR-CALDESC:Live 7-day activities and start reminders from Planova Kidz");
  if (data.timeZone && IANA_TZ_REGEX.test(data.timeZone)) {
    lines.push(`X-WR-TIMEZONE:${data.timeZone}`);
  }
  lines.push("X-PUBLISHED-TTL:PT15M");
  lines.push("REFRESH-INTERVAL;VALUE=DURATION:PT15M");

  const now = new Date();
  const nowStamp = formatUtcStamp(now);

  // Shift UTC clock by the family's timezoneOffset so "today" matches their local calendar date
  const tzOffsetMs =
    typeof data.timezoneOffset === "number" &&
    Number.isFinite(data.timezoneOffset) &&
    Math.abs(data.timezoneOffset) <= 840
      ? data.timezoneOffset * 60_000
      : 0;
  const familyNow = new Date(now.getTime() - tzOffsetMs);

  const daysPlan = Array.isArray(data.plan?.days) ? data.plan.days : [];

  for (let offset = 0; offset < 7; offset++) {
    const targetDay = new Date(
      Date.UTC(
        familyNow.getUTCFullYear(),
        familyNow.getUTCMonth(),
        familyNow.getUTCDate() + offset
      )
    );
    const dayName = DAYS_OF_WEEK[targetDay.getUTCDay()];
    const matchingDayPlan = daysPlan.find((d) => d?.day === dayName);
    if (!matchingDayPlan || !Array.isArray(matchingDayPlan.slots)) {
      continue;
    }

    matchingDayPlan.slots.forEach((slot, slotIdx) => {
      const rawActivity = String(slot?.activity || "Scheduled Activity");
      const isFreeTime =
        slot?.type === "FreeTime" ||
        rawActivity.toLowerCase().includes("free time");
      if (isFreeTime) return;

      const timeStr = String(slot?.time || "09:00 AM");
      const { hours, minutes } = parseTime12or24(timeStr);
      const durationMins = parseDurationMinutes(String(slot?.duration || "30m"));

      const startUtcPseudo = new Date(
        Date.UTC(
          targetDay.getUTCFullYear(),
          targetDay.getUTCMonth(),
          targetDay.getUTCDate(),
          hours,
          minutes,
          0
        )
      );
      const endUtcPseudo = new Date(
        startUtcPseudo.getTime() + durationMins * 60_000
      );

      const startICal = formatLocalDateTime(
        startUtcPseudo.getUTCFullYear(),
        startUtcPseudo.getUTCMonth() + 1,
        startUtcPseudo.getUTCDate(),
        startUtcPseudo.getUTCHours(),
        startUtcPseudo.getUTCMinutes()
      );
      const endICal = formatLocalDateTime(
        endUtcPseudo.getUTCFullYear(),
        endUtcPseudo.getUTCMonth() + 1,
        endUtcPseudo.getUTCDate(),
        endUtcPseudo.getUTCHours(),
        endUtcPseudo.getUTCMinutes()
      );

      const dateKey = `${startUtcPseudo.getUTCFullYear()}${pad2(
        startUtcPseudo.getUTCMonth() + 1
      )}${pad2(startUtcPseudo.getUTCDate())}`;
      const uid = `${data.feedId}-${dayName}-${slotIdx}-${dateKey}@planovakidz.app`;

      const safeActivity = escapeICalText(rawActivity, 120);
      const safeType = slot?.type ? `[${escapeICalText(slot.type, 30)}] ` : "";
      const safeDuration = escapeICalText(String(slot?.duration || "30m"), 30);
      const safeTime = escapeICalText(timeStr, 30);

      const summary = `${kidName}: ${safeType}${safeActivity}`;
      const description =
        `Planova Kidz Activity\\nActivity: ${safeActivity}` +
        `\\nDuration: ${safeDuration}\\nStart Time: ${safeTime}\\nAssigned to: ${kidName}`;

      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${uid}`);
      lines.push(`DTSTAMP:${nowStamp}`);
      lines.push(`DTSTART:${startICal}`);
      lines.push(`DTEND:${endICal}`);
      lines.push(`SUMMARY:${summary}`);
      lines.push(`DESCRIPTION:${description}`);
      lines.push("STATUS:CONFIRMED");

      // Native Lock-Screen Start Notification Alarm
      lines.push("BEGIN:VALARM");
      lines.push("ACTION:DISPLAY");
      lines.push(`DESCRIPTION:${kidName} is starting: ${safeActivity}!`);
      lines.push("TRIGGER:-PT0M");
      lines.push("END:VALARM");

      lines.push("END:VEVENT");
    });
  }

  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n";
}

function generatePlaceholderICS(): string {
  const now = new Date();
  const end = new Date(now.getTime() + 30 * 60_000);
  return (
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Planova Kidz//Weekly Family Schedule//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      "X-WR-CALNAME:Planova Kidz Schedule",
      "X-PUBLISHED-TTL:PT15M",
      "REFRESH-INTERVAL;VALUE=DURATION:PT15M",
      "BEGIN:VEVENT",
      `UID:placeholder-planova@planovakidz.app`,
      `DTSTAMP:${formatUtcStamp(now)}`,
      `DTSTART:${formatUtcStamp(now)}`,
      `DTEND:${formatUtcStamp(end)}`,
      "SUMMARY:Planova Kidz Connected — Waiting for first plan sync",
      "DESCRIPTION:Open Planova Kidz and tap Sync Now to populate your 7-day schedule.",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n") + "\r\n"
  );
}

function renderParentPageHtml(
  feedId: string,
  host: string,
  data: StoredCalendarData | null
): string {
  const kidName = escapeHtml(data?.kidName?.trim() || "Your Child");
  const webcalUrl = `webcal://${host}/api/calendar/${feedId}.ics`;
  const httpUrl = `https://${host}/api/calendar/${feedId}.ics`;
  const googleCalUrl = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(
    httpUrl
  )}`;
  const downloadFilename = `${sanitizeFilename(data?.kidName || "planova")}-schedule.ics`;

  const updatedLabel = data?.updatedAt
    ? `Last synced: ${escapeHtml(new Date(data.updatedAt).toUTCString())}`
    : "Ready for first sync from Planova Kidz";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Subscribe to ${kidName}'s Schedule — Planova Kidz</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #f8fafc;
      color: #0f172a;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .card {
      max-width: 420px;
      width: 100%;
      background: #ffffff;
      border-radius: 28px;
      padding: 32px 24px;
      border: 1px solid #e2e8f0;
      box-shadow: 0 20px 45px -15px rgba(15, 23, 42, 0.12);
      text-align: center;
    }
    .icon {
      width: 64px;
      height: 64px;
      margin: 0 auto 16px;
      border-radius: 18px;
      background: linear-gradient(135deg, #4f46e5, #7c3aed);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 28px;
    }
    h1 { font-size: 22px; font-weight: 800; letter-spacing: -0.02em; margin-bottom: 8px; }
    .subtitle { font-size: 14px; color: #475569; line-height: 1.5; margin-bottom: 20px; }
    .callout {
      background: #fffbeb;
      border: 1px solid #fde68a;
      border-radius: 16px;
      padding: 14px;
      text-align: left;
      font-size: 12px;
      color: #78350f;
      line-height: 1.5;
      margin-bottom: 20px;
    }
    .btn {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      padding: 15px 18px;
      border-radius: 16px;
      font-size: 13px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      text-decoration: none;
      margin-bottom: 10px;
      transition: transform 0.12s ease;
    }
    .btn:active { transform: scale(0.98); }
    .btn-apple { background: #4f46e5; color: #ffffff; }
    .btn-google { background: #0f172a; color: #ffffff; }
    .btn-ics { background: #f1f5f9; color: #334155; font-size: 12px; }
    .footer {
      margin-top: 18px;
      padding-top: 14px;
      border-top: 1px solid #f1f5f9;
      font-size: 11px;
      color: #94a3b8;
      line-height: 1.6;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">📅</div>
    <h1>${kidName}'s Live Schedule</h1>
    <p class="subtitle">
      Subscribe once on your iPhone or Android phone to automatically receive updated activities and Lock Screen reminders.
    </p>
    <div class="callout">
      <strong>🔔 Subscribe Once, Auto-Updates Forever:</strong>
      Whenever ${kidName}'s weekly schedule changes in Planova Kidz, your calendar updates automatically in the background.
    </div>
    <a class="btn btn-apple" href="${escapeHtml(webcalUrl)}"> Subscribe in Apple Calendar</a>
    <a class="btn btn-google" href="${escapeHtml(googleCalUrl)}" target="_blank" rel="noopener noreferrer">🗓️ Add to Google Calendar</a>
    <a class="btn btn-ics" href="${escapeHtml(httpUrl)}" download="${escapeHtml(downloadFilename)}">⬇️ Download .ics Snapshot</a>
    <div class="footer">
      <div>Planova Kidz • Live Cloud Calendar</div>
      <div>${updatedLabel}</div>
    </div>
  </div>
</body>
</html>`;
}

function extractWriteToken(request: Request): string {
  const authHeader = request.headers.get("Authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  return (request.headers.get("X-Write-Token") || "").trim();
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    // 1. Health Check
    if (
      request.method === "GET" &&
      (pathname === "/" || pathname === "/api/health")
    ) {
      return jsonResponse(
        {
          status: "ok",
          service: "planova-kidz-calendar",
          kvBound: Boolean(env.CALENDARS),
          geminiConfigured: Boolean(env.GEMINI_API_KEY),
        },
        request
      );
    }

    // 1b. Gemini API Status
    if (request.method === "GET" && pathname === "/api/gemini/status") {
      return jsonResponse({ configured: Boolean(env.GEMINI_API_KEY) }, request);
    }

    // 1c. Generate Weekly Plan (Server-Side Gemini)
    if (request.method === "POST" && pathname === "/api/gemini/plan") {
      if (!env.GEMINI_API_KEY) {
        return jsonResponse(
          { error: "Gemini API key is not configured on the Cloudflare Worker. Run: npx wrangler secret put GEMINI_API_KEY" },
          request,
          500
        );
      }

      const rawText = await request.text();
      if (rawText.length > MAX_BODY_BYTES) {
        return jsonResponse({ error: "Payload too large" }, request, 413);
      }

      let body: any;
      try {
        body = JSON.parse(rawText);
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, request, 400);
      }

      const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) {
        return jsonResponse({ error: "Prompt is required." }, request, 400);
      }
      if (prompt.length > 40000) {
        return jsonResponse({ error: "Prompt is too large." }, request, 413);
      }

      try {
        const data = await callGeminiRestWithRetry(env.GEMINI_API_KEY, "gemini-3.1-flash-lite", {
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              required: ["days", "tips"],
              properties: {
                days: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    required: ["day", "slots"],
                    properties: {
                      day: { type: "STRING" },
                      slots: {
                        type: "ARRAY",
                        items: {
                          type: "OBJECT",
                          required: ["activity", "duration", "type", "isFlexible"],
                          properties: {
                            time: { type: "STRING" },
                            activity: { type: "STRING" },
                            duration: { type: "STRING" },
                            type: { type: "STRING" },
                            isFlexible: { type: "BOOLEAN" },
                            reminder: { type: "BOOLEAN" },
                          },
                        },
                      },
                    },
                  },
                },
                tips: {
                  type: "ARRAY",
                  items: { type: "STRING" },
                },
              },
            },
          },
        });

        const parts = data?.candidates?.[0]?.content?.parts || [];
        const text = parts.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("").trim();
        if (!text) {
          return jsonResponse({ error: "Empty response from Gemini API." }, request, 502);
        }

        return jsonResponse({ text }, request);
      } catch (error: any) {
        const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 500;
        return jsonResponse(
          { error: error?.message || "Failed to generate weekly plan." },
          request,
          status
        );
      }
    }

    // 1d. Generate Kids Story Text (Server-Side Gemini)
    if (request.method === "POST" && pathname === "/api/gemini/story/text") {
      if (!env.GEMINI_API_KEY) {
        return jsonResponse(
          { error: "Gemini API key is not configured on the Cloudflare Worker." },
          request,
          500
        );
      }

      let body: any = {};
      try {
        const rawText = await request.text();
        if (rawText) body = JSON.parse(rawText);
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, request, 400);
      }

      const requestedTheme = typeof body?.theme === "string" ? body.theme.trim().slice(0, 200) : "";
      const theme = requestedTheme || STORY_THEMES[Math.floor(Math.random() * STORY_THEMES.length)];

      try {
        const data = await callGeminiRestWithRetry(env.GEMINI_API_KEY, "gemini-3.1-flash-lite", {
          contents: [
            {
              role: "user",
              parts: [{ text: `Tell a very short, exciting 3-sentence story for a child about ${theme}.` }],
            },
          ],
        });

        const parts = data?.candidates?.[0]?.content?.parts || [];
        const text =
          parts.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("").trim() ||
          "Once upon a time, there was a magical adventure...";

        return jsonResponse({ text }, request);
      } catch (error: any) {
        const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 500;
        return jsonResponse(
          { error: error?.message || "Failed to generate story text." },
          request,
          status
        );
      }
    }

    // 1e. Generate Kids Story Audio (Server-Side Gemini TTS)
    if (request.method === "POST" && pathname === "/api/gemini/story/audio") {
      if (!env.GEMINI_API_KEY) {
        return jsonResponse(
          { error: "Gemini API key is not configured on the Cloudflare Worker." },
          request,
          500
        );
      }

      let body: any;
      try {
        body = JSON.parse(await request.text());
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, request, 400);
      }

      const text = typeof body?.text === "string" ? body.text.trim() : "";
      if (!text) {
        return jsonResponse({ error: "Story text is required." }, request, 400);
      }
      if (text.length > 2000) {
        return jsonResponse({ error: "Story text is too long." }, request, 413);
      }

      try {
        const data = await callGeminiRestWithRetry(env.GEMINI_API_KEY, "gemini-3.8-flash-lite-tts", {
          contents: [
            {
              role: "user",
              parts: [
                {
                  text,
                  speechMetadata: {
                    style: "Excited, warm, playful kids storyteller",
                  },
                },
              ],
            },
          ],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Kore" },
              },
            },
          },
        });

        const audioPart = (data?.candidates?.[0]?.content?.parts || []).find((p: any) => p?.inlineData);
        const base64Audio = audioPart?.inlineData?.data;
        const mimeType = audioPart?.inlineData?.mimeType || "audio/wav";

        if (!base64Audio) {
          return jsonResponse({ error: "No audio data in Gemini response." }, request, 502);
        }

        return jsonResponse({ audio: base64Audio, mimeType }, request);
      } catch (error: any) {
        const status = Number(error?.status) >= 400 && Number(error?.status) < 600 ? Number(error.status) : 500;
        return jsonResponse(
          { error: error?.message || "Failed to generate story audio." },
          request,
          status
        );
      }
    }

    // 2. Sync Schedule from Kid's App
    if (request.method === "POST" && pathname === "/api/calendar/sync") {
      if (!env.CALENDARS) {
        return jsonResponse(
          { error: "KV namespace CALENDARS is not configured in wrangler.toml" },
          request,
          500
        );
      }

      const contentLength = Number(request.headers.get("Content-Length") || "0");
      if (contentLength > MAX_BODY_BYTES) {
        return jsonResponse({ error: "Payload too large" }, request, 413);
      }

      const rawText = await request.text();
      if (rawText.length > MAX_BODY_BYTES) {
        return jsonResponse({ error: "Payload too large" }, request, 413);
      }

      let body: any;
      try {
        body = JSON.parse(rawText);
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, request, 400);
      }

      const feedId = typeof body?.feedId === "string" ? body.feedId.trim() : "";
      if (!FEED_ID_REGEX.test(feedId)) {
        return jsonResponse({ error: "Invalid feedId format" }, request, 400);
      }

      const writeToken = extractWriteToken(request);
      if (writeToken.length < 16 || writeToken.length > 128) {
        return jsonResponse(
          { error: "Missing or invalid write token" },
          request,
          401
        );
      }

      const incomingHash = await sha256Hex(writeToken);
      const kvKey = `cal:${feedId}`;
      const existingRaw = await env.CALENDARS.get(kvKey);

      if (existingRaw) {
        try {
          const existing = JSON.parse(existingRaw) as StoredCalendarData;
          if (
            existing.writeTokenHash &&
            !timingSafeEqual(existing.writeTokenHash, incomingHash)
          ) {
            return jsonResponse(
              { error: "Unauthorized: write token does not match this calendar feed" },
              request,
              403
            );
          }
        } catch {
          // Overwrite corrupted legacy entry
        }
      }

      const rawDays = Array.isArray(body?.plan?.days) ? body.plan.days.slice(0, 7) : [];
      const sanitizedDays: DayPlan[] = rawDays.map((d: any) => ({
        day: typeof d?.day === "string" ? d.day.slice(0, 20) : "",
        slots: Array.isArray(d?.slots)
          ? d.slots.slice(0, 40).map((s: any) => ({
              time: typeof s?.time === "string" ? s.time.slice(0, 20) : "",
              duration:
                typeof s?.duration === "string" ? s.duration.slice(0, 20) : "30m",
              activity:
                typeof s?.activity === "string" ? s.activity.slice(0, 120) : "",
              type: typeof s?.type === "string" ? s.type.slice(0, 30) : "",
            }))
          : [],
      }));

      const timeZone =
        typeof body?.timeZone === "string" && IANA_TZ_REGEX.test(body.timeZone)
          ? body.timeZone
          : undefined;

      const entry: StoredCalendarData = {
        feedId,
        writeTokenHash: incomingHash,
        kidName:
          typeof body?.kidName === "string" && body.kidName.trim()
            ? body.kidName.trim().slice(0, 60)
            : "Planova Kid",
        plan: { days: sanitizedDays },
        updatedAt: new Date().toISOString(),
        timezoneOffset:
          typeof body?.timezoneOffset === "number" &&
          Number.isFinite(body.timezoneOffset)
            ? body.timezoneOffset
            : 0,
        timeZone,
      };

      await env.CALENDARS.put(kvKey, JSON.stringify(entry), {
        expirationTtl: KV_TTL_SECONDS,
      });

      const host = url.host;
      return jsonResponse(
        {
          success: true,
          feedId,
          httpFeedUrl: `https://${host}/api/calendar/${feedId}.ics`,
          webcalFeedUrl: `webcal://${host}/api/calendar/${feedId}.ics`,
          parentPageUrl: `https://${host}/parent/calendar/${feedId}`,
          updatedAt: entry.updatedAt,
        },
        request
      );
    }

    // 3. Serve Live .ics Feed (Apple Calendar / Google Calendar subscription)
    const icsMatch = pathname.match(/^\/api\/calendar\/([a-zA-Z0-9_-]{6,64})(?:\.ics)?$/);
    if (request.method === "GET" && icsMatch) {
      const feedId = icsMatch[1];
      const existingRaw = env.CALENDARS
        ? await env.CALENDARS.get(`cal:${feedId}`)
        : null;

      if (!existingRaw) {
        return new Response(generatePlaceholderICS(), {
          status: 200,
          headers: {
            "Content-Type": "text/calendar; charset=utf-8",
            "Content-Disposition": 'inline; filename="planova-schedule.ics"',
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "X-Published-TTL": "PT15M",
            ...corsHeaders(request),
          },
        });
      }

      const data = JSON.parse(existingRaw) as StoredCalendarData;
      const icsContent = generateICS(data);
      const filename = `${sanitizeFilename(data.kidName)}-schedule.ics`;

      return new Response(icsContent, {
        status: 200,
        headers: {
          "Content-Type": "text/calendar; charset=utf-8",
          "Content-Disposition": `inline; filename="${filename}"`,
          "Cache-Control": "no-cache, no-store, must-revalidate",
          "X-Published-TTL": "PT15M",
          ...corsHeaders(request),
        },
      });
    }

    // 4. Parent 1-Click Subscribe Landing Page
    const parentMatch = pathname.match(/^\/parent\/calendar\/([a-zA-Z0-9_-]{6,64})$/);
    if (request.method === "GET" && parentMatch) {
      const feedId = parentMatch[1];
      const existingRaw = env.CALENDARS
        ? await env.CALENDARS.get(`cal:${feedId}`)
        : null;
      const data = existingRaw
        ? (JSON.parse(existingRaw) as StoredCalendarData)
        : null;

      return new Response(renderParentPageHtml(feedId, url.host, data), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    return jsonResponse({ error: "Not found" }, request, 404);
  },
};

import { WeeklyPlan, UserSettings } from '../types';

export const DEFAULT_CALENDAR_WORKER_URL =
  'https://planova-kidz-calendar.planovakidz.workers.dev';

export const ENV_CALENDAR_WORKER_URL: string =
  (import.meta as any).env?.VITE_CALENDAR_WORKER_URL ||
  (import.meta as any).env?.VITE_APP_URL ||
  (import.meta as any).env?.VITE_API_URL ||
  DEFAULT_CALENDAR_WORKER_URL;

const DAYS_OF_WEEK = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function randomHex(byteLength: number): string {
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let fallback = '';
  for (let i = 0; i < byteLength * 2; i++) {
    fallback += Math.floor(Math.random() * 16).toString(16);
  }
  return fallback;
}

function parseTime12or24(timeStr: string): { hours: number; minutes: number } {
  if (!timeStr) return { hours: 9, minutes: 0 };
  const clean = timeStr.trim();
  const match12 = clean.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (match12) {
    let h = parseInt(match12[1], 10);
    const m = parseInt(match12[2], 10);
    const period = match12[3].toUpperCase();
    if (period === "PM" && h < 12) h += 12;
    if (period === "AM" && h === 12) h = 0;
    return { hours: h, minutes: m };
  }
  const match24 = clean.match(/(\d+):(\d+)/);
  if (match24) {
    return { hours: parseInt(match24[1], 10), minutes: parseInt(match24[2], 10) };
  }
  return { hours: 9, minutes: 0 };
}

function parseDurationMinutes(durStr: string): number {
  if (!durStr) return 30;
  let mins = 0;
  const hMatch = durStr.match(/(\d+(\.\d+)?)h/);
  const mMatch = durStr.match(/(\d+(\.\d+)?)m/);
  if (hMatch) mins += parseFloat(hMatch[1]) * 60;
  if (mMatch) mins += parseFloat(mMatch[1]);
  return mins > 0 ? Math.round(mins) : 30;
}

function formatICalDate(d: Date): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  const year = d.getFullYear();
  const month = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hours = pad(d.getHours());
  const minutes = pad(d.getMinutes());
  const seconds = pad(d.getSeconds());
  return `${year}${month}${day}T${hours}${minutes}${seconds}`;
}

function escapeICalText(value: string, maxLen = 200): string {
  return String(value ?? '')
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .trim()
    .slice(0, maxLen);
}

function validateServerUrl(raw: string): { valid: boolean; normalized?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, normalized: '' };
  }

  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  try {
    const parsed = new URL(withProtocol);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { valid: false, error: 'URL must start with https://' };
    }
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol === 'http:' && !isLocal) {
      return { valid: false, error: 'Please use an https:// URL for your Cloudflare Worker' };
    }
    if (!parsed.hostname || !parsed.hostname.includes('.') && !isLocal) {
      return { valid: false, error: 'Please enter a valid Worker URL (e.g. https://planova-kidz-calendar.yourname.workers.dev)' };
    }
    return { valid: true, normalized: `${parsed.protocol}//${parsed.host}` };
  } catch {
    return { valid: false, error: 'Please enter a valid URL (e.g. https://planova-kidz-calendar.yourname.workers.dev)' };
  }
}

export class CalendarService {
  private static FEED_ID_KEY = 'kids_calendar_feed_id';
  private static WRITE_TOKEN_KEY = 'kids_calendar_write_token';
  private static LAST_SYNC_KEY = 'kids_calendar_last_sync';
  private static CUSTOM_HOST_KEY = 'kids_calendar_custom_host';

  public static getFeedId(): string {
    let feedId = localStorage.getItem(this.FEED_ID_KEY);
    if (!feedId || !/^[a-zA-Z0-9_-]{6,64}$/.test(feedId)) {
      feedId = `fam_${randomHex(10)}`;
      localStorage.setItem(this.FEED_ID_KEY, feedId);
    }
    return feedId;
  }

  public static getWriteToken(): string {
    let token = localStorage.getItem(this.WRITE_TOKEN_KEY);
    if (!token || token.length < 16) {
      token = randomHex(20);
      localStorage.setItem(this.WRITE_TOKEN_KEY, token);
    }
    return token;
  }

  public static getLastSyncTime(): string | null {
    return localStorage.getItem(this.LAST_SYNC_KEY);
  }

  public static getCustomHost(): string {
    return localStorage.getItem(this.CUSTOM_HOST_KEY) || '';
  }

  public static getEnvWorkerUrl(): string {
    if (!ENV_CALENDAR_WORKER_URL) return '';
    const check = validateServerUrl(ENV_CALENDAR_WORKER_URL);
    return check.valid && check.normalized ? check.normalized : '';
  }

  public static setCustomHost(host: string): { valid: boolean; normalized?: string; error?: string } {
    const check = validateServerUrl(host);
    if (!check.valid) {
      return check;
    }
    if (!check.normalized) {
      localStorage.removeItem(this.CUSTOM_HOST_KEY);
      return { valid: true, normalized: '' };
    }
    localStorage.setItem(this.CUSTOM_HOST_KEY, check.normalized);
    return { valid: true, normalized: check.normalized };
  }

  public static isPublicServerConfigured(): boolean {
    const customHost = this.getCustomHost();
    if (customHost) {
      const check = validateServerUrl(customHost);
      if (check.valid && check.normalized && !check.normalized.includes('localhost')) {
        return true;
      }
    }

    const envUrl = this.getEnvWorkerUrl();
    if (envUrl && !envUrl.includes('localhost') && !envUrl.includes('ais-pre-')) {
      return true;
    }

    if (typeof window === 'undefined') return false;
    const host = window.location.host;
    const isLocalOrPreview =
      !host ||
      host.includes('localhost') ||
      host.includes('127.0.0.1') ||
      host.includes('.run.app') ||
      window.location.protocol === 'capacitor:' ||
      window.location.protocol === 'ionic:';

    return !isLocalOrPreview;
  }

  public static getBaseUrl(): string {
    const customHost = this.getCustomHost();
    if (customHost) {
      const check = validateServerUrl(customHost);
      if (check.valid && check.normalized) {
        return check.normalized;
      }
    }

    const envUrl = this.getEnvWorkerUrl();
    if (envUrl) {
      return envUrl;
    }

    if (typeof window !== 'undefined') {
      const host = window.location.host;
      const protocol = window.location.protocol;
      const isLocalOrCapacitor =
        !host ||
        host.includes('localhost') ||
        host.includes('127.0.0.1') ||
        protocol === 'capacitor:' ||
        protocol === 'ionic:';

      if (!isLocalOrCapacitor && !host.includes('.run.app')) {
        return `${protocol}//${host}`;
      }
    }

    return '';
  }

  public static getCalendarUrls(feedId?: string) {
    const id = feedId || this.getFeedId();
    const baseUrl = this.getBaseUrl();

    if (!baseUrl) {
      return {
        id,
        baseUrl: '',
        httpFeedUrl: '',
        webcalUrl: '',
        googleCalUrl: '',
        parentPageUrl: ''
      };
    }

    let host = '';
    let protocol = 'https:';
    try {
      const parsed = new URL(baseUrl);
      host = parsed.host;
      protocol = parsed.protocol;
    } catch {
      return {
        id,
        baseUrl: '',
        httpFeedUrl: '',
        webcalUrl: '',
        googleCalUrl: '',
        parentPageUrl: ''
      };
    }

    const httpFeedUrl = `${protocol}//${host}/api/calendar/${id}.ics`;
    const webcalUrl = `webcal://${host}/api/calendar/${id}.ics`;
    const googleCalUrl = `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(httpFeedUrl)}`;
    const parentPageUrl = `${protocol}//${host}/parent/calendar/${id}`;

    return {
      id,
      baseUrl,
      httpFeedUrl,
      webcalUrl,
      googleCalUrl,
      parentPageUrl
    };
  }

  public static async testConnection(urlToTest?: string): Promise<{ ok: boolean; error?: string }> {
    const raw = urlToTest ?? this.getBaseUrl();
    const check = validateServerUrl(raw);
    if (!check.valid || !check.normalized) {
      return { ok: false, error: check.error || 'Please enter your Cloudflare Worker URL' };
    }

    try {
      const response = await fetch(`${check.normalized}/api/health`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        return { ok: false, error: `Worker returned status ${response.status}` };
      }
      const data = await response.json();
      if (data?.status === 'ok' && data?.kvBound === false) {
        return { ok: false, error: 'Worker is online, but KV namespace CALENDARS is not bound yet in wrangler.toml' };
      }
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: 'Could not reach Worker URL. Make sure you ran `npm run deploy`.' };
    }
  }

  public static async syncPlan(
    plan: WeeklyPlan | null,
    kidName: string,
    settings?: UserSettings
  ): Promise<{ success: boolean; notConfigured?: boolean; error?: string }> {
    const baseUrl = this.getBaseUrl();
    if (!baseUrl) {
      return { success: false, notConfigured: true, error: 'Cloudflare Worker URL not configured yet' };
    }

    try {
      const feedId = this.getFeedId();
      const writeToken = this.getWriteToken();
      const timezoneOffset = new Date().getTimezoneOffset();
      let timeZone: string | undefined;
      try {
        timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      } catch {
        timeZone = undefined;
      }

      const response = await fetch(`${baseUrl}/api/calendar/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${writeToken}`,
        },
        body: JSON.stringify({
          feedId,
          kidName: kidName || 'Planova Kid',
          plan: plan || { days: [] },
          settings,
          timezoneOffset,
          timeZone,
        }),
      });

      if (!response.ok) {
        let message = `Sync failed with status: ${response.status}`;
        try {
          const errJson = await response.json();
          if (errJson?.error) message = errJson.error;
        } catch {
          // ignore non-json error body
        }
        throw new Error(message);
      }

      localStorage.setItem(this.LAST_SYNC_KEY, new Date().toISOString());
      return { success: true };
    } catch (err: any) {
      console.error('[CalendarService] syncPlan error:', err);
      return { success: false, error: err.message || 'Failed to sync calendar' };
    }
  }

  public static generateClientICS(plan: WeeklyPlan | null, kidName: string): string {
    const name = escapeICalText(kidName?.trim() || "Planova Kid", 60);
    const calName = `Planova: ${name}'s Schedule`;
    const lines: string[] = [];

    lines.push("BEGIN:VCALENDAR");
    lines.push("VERSION:2.0");
    lines.push("PRODID:-//Planova Kidz//Weekly Family Schedule//EN");
    lines.push("CALSCALE:GREGORIAN");
    lines.push("METHOD:PUBLISH");
    lines.push(`X-WR-CALNAME:${calName}`);
    lines.push("X-WR-CALDESC:Live 7-day activities and start reminders from Planova Kidz");
    lines.push("X-PUBLISHED-TTL:PT15M");
    lines.push("REFRESH-INTERVAL;VALUE=DURATION:PT15M");

    const now = new Date();
    const nowStamp = formatICalDate(now) + "Z";
    const next7Days: { date: Date; dayName: string }[] = [];

    for (let offset = 0; offset < 7; offset++) {
      const targetDate = new Date(now);
      targetDate.setDate(now.getDate() + offset);
      const dayName = DAYS_OF_WEEK[targetDate.getDay()];
      next7Days.push({ date: targetDate, dayName });
    }

    const daysPlan = plan?.days || [];

    next7Days.forEach(({ date, dayName }) => {
      const matchingDayPlan = daysPlan.find((d: any) => d.day === dayName);
      if (!matchingDayPlan || !matchingDayPlan.slots || matchingDayPlan.slots.length === 0) {
        return;
      }

      matchingDayPlan.slots.forEach((slot: any, slotIdx: number) => {
        const rawActivity = slot.activity || "Scheduled Activity";
        const isFreeTime = slot.type === "FreeTime" || rawActivity.toLowerCase().includes("free time");
        if (isFreeTime) return;

        const timeStr = slot.time || "09:00 AM";
        const { hours, minutes } = parseTime12or24(timeStr);
        const durationMins = parseDurationMinutes(slot.duration || "30m");

        const startDate = new Date(date);
        startDate.setHours(hours, minutes, 0, 0);

        const endDate = new Date(startDate.getTime() + durationMins * 60 * 1000);
        const startICal = formatICalDate(startDate);
        const endICal = formatICalDate(endDate);
        const uid = `client-${dayName}-${slotIdx}-${startDate.getFullYear()}${(startDate.getMonth() + 1).toString().padStart(2, '0')}${startDate.getDate().toString().padStart(2, '0')}@planovakidz.app`;

        const safeActivity = escapeICalText(rawActivity, 120);
        const typeLabel = slot.type ? `[${escapeICalText(slot.type, 30)}] ` : "";
        const summary = `${name}: ${typeLabel}${safeActivity}`;
        const description = `Planova Kidz Activity\\nActivity: ${safeActivity}\\nDuration: ${escapeICalText(slot.duration || '30m', 30)}\\nStart Time: ${escapeICalText(timeStr, 30)}\\nAssigned to: ${name}`;

        lines.push("BEGIN:VEVENT");
        lines.push(`UID:${uid}`);
        lines.push(`DTSTAMP:${nowStamp}`);
        lines.push(`DTSTART:${startICal}`);
        lines.push(`DTEND:${endICal}`);
        lines.push(`SUMMARY:${summary}`);
        lines.push(`DESCRIPTION:${description}`);
        lines.push("STATUS:CONFIRMED");

        lines.push("BEGIN:VALARM");
        lines.push("ACTION:DISPLAY");
        lines.push(`DESCRIPTION:${name} is starting: ${safeActivity}!`);
        lines.push("TRIGGER:-PT0M");
        lines.push("END:VALARM");

        lines.push("END:VEVENT");
      });
    });

    lines.push("END:VCALENDAR");
    return lines.join("\r\n");
  }

  public static async openOrShareICS(plan: WeeklyPlan | null, kidName: string): Promise<boolean> {
    const icsContent = this.generateClientICS(plan, kidName);
    const filename = `${(kidName || 'planova').toLowerCase().replace(/[^a-z0-9]/g, '-')}-schedule.ics`;

    if (typeof navigator !== 'undefined' && navigator.share && typeof File !== 'undefined') {
      try {
        const file = new File([icsContent], filename, { type: 'text/calendar' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: `${kidName || 'Child'}'s Weekly Schedule`,
            text: `Open this file to add ${kidName || 'your child'}'s 7-day schedule to Apple Calendar!`
          });
          return true;
        }
      } catch (err: any) {
        if (err.name === 'AbortError') return false;
      }
    }

    this.downloadOrOpenClientICS(plan, kidName);
    return true;
  }

  public static downloadOrOpenClientICS(plan: WeeklyPlan | null, kidName: string) {
    const icsContent = this.generateClientICS(plan, kidName);
    const filename = `${(kidName || 'planova').toLowerCase().replace(/[^a-z0-9]/g, '-')}-schedule.ics`;

    const isIOS = typeof navigator !== 'undefined' && (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

    if (isIOS) {
      const dataUri = 'data:text/calendar;charset=utf-8,' + encodeURIComponent(icsContent);
      window.location.href = dataUri;
      return;
    }

    const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  public static async shareLink(kidName: string): Promise<boolean> {
    const urls = this.getCalendarUrls();
    if (!urls.parentPageUrl) return false;

    const name = kidName || 'your child';
    const shareData = {
      title: `${name}'s Live Schedule - Planova Kidz`,
      text: `Subscribe once to ${name}'s weekly schedule so Apple Calendar updates automatically!`,
      url: urls.parentPageUrl
    };

    if (navigator.share && navigator.canShare && navigator.canShare(shareData)) {
      try {
        await navigator.share(shareData);
        return true;
      } catch {
        // User cancelled or share error, fallback to clipboard
      }
    }

    try {
      await navigator.clipboard.writeText(urls.parentPageUrl);
      return true;
    } catch {
      return false;
    }
  }
}

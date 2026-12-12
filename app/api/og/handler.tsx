// app/api/og/handler.tsx
// Request flow follows upstream bunizao/ogis (themes, server-side images, cache
// policy). Fork additions: optional HMAC signature check, required title/site,
// and dates shown as 2026.12.12.

import { ImageResponse } from '@vercel/og';
import { NextRequest } from 'next/server';
import { ogCacheControl } from '@/app/lib/og-cache-control';
import { loadRemoteImage, reconstructImageUrl } from '@/app/lib/og-remote-image';
import { resolveOgSecurityConfig } from '@/app/lib/og-security';
import { normalizeOgTheme } from '@/app/lib/og-themes';
import { themes } from './themes';
import { loadCjkFonts } from './themes/cjk-fonts';

const securityConfig = resolveOgSecurityConfig();
const signatureSecret = securityConfig.signatureSecret;
const hasSignatureProtection = securityConfig.hasSignatureProtection;

// Themes clamp text visually; these caps only bound the work one request can ask for.
const MAX_LENGTH = {
  title: 200,
  site: 80,
  excerpt: 300,
  author: 80,
  date: 40,
  tag: 40,
  reading: 40,
} as const;

// Built from a string: SWC emits the line/paragraph separators of a regex
// literal as raw characters, which webpack then fails to parse.
const UNICODE_SPACES = new RegExp('[\\u2000-\\u200F\\u2028-\\u202F]', 'g');

function sanitizeText(text: string): string {
  return text
    .replace(/[⸺⸻—–]+|-{2,}/g, ' — ')
    .replace(/[""“”]/g, '"')
    .replace(/[''‘’]/g, "'")
    .replace(/…/g, '...')
    .replace(UNICODE_SPACES, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function readText(searchParams: URLSearchParams, name: keyof typeof MAX_LENGTH): string {
  const value = sanitizeText(searchParams.get(name) ?? '');
  // Slice by code point so a cap never splits an emoji or surrogate pair.
  return Array.from(value).slice(0, MAX_LENGTH[name]).join('');
}

function formatDate(date: string): string {
  return date.replace(/\s*[—-]\s*/g, '.');
}

function readAccent(value: string | null): string | null {
  const hex = (value ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(hex)) return `#${hex.toLowerCase()}`;
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    return `#${hex.replace(/./g, digit => digit + digit).toLowerCase()}`;
  }
  return null;
}

// --- 签名校验 ---

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

function canonicalizeSearchParams(searchParams: URLSearchParams): string {
  const entries: Array<[string, string]> = [];
  searchParams.forEach((value, key) => {
    if (key === 'sig') return; // 排除签名本身
    entries.push([key, value]);
  });
  entries.sort((a, b) => (a[0] < b[0] ? -1 : 1)); // 参数排序确保哈希一致
  return entries
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

async function signPayload(payload: string): Promise<string> {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(signatureSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signed = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(payload));
  return Array.from(new Uint8Array(signed))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hasValidSignature(requestUrl: URL): Promise<boolean> {
  if (!hasSignatureProtection) return true;

  const providedSig = (requestUrl.searchParams.get('sig') ?? '').trim();
  if (!providedSig) return false;

  const payload = canonicalizeSearchParams(requestUrl.searchParams) || '__empty__';
  return constantTimeEqual(await signPayload(payload), providedSig);
}

// --- 主处理函数 ---

export async function handleOgGet(request: NextRequest, routeKey: string): Promise<Response> {
  const requestUrl = new URL(request.url);

  if (!(await hasValidSignature(requestUrl))) {
    return new Response('Invalid or Missing Signature', { status: 403 });
  }

  const { searchParams } = requestUrl;
  const themeContext = { searchParams };

  const themeName = normalizeOgTheme(searchParams.get('theme'));
  const theme = themes[themeName];

  const text = {
    title: readText(searchParams, 'title'),
    site: readText(searchParams, 'site'),
    excerpt: readText(searchParams, 'excerpt'),
    author: readText(searchParams, 'author'),
    date: formatDate(readText(searchParams, 'date')),
    tag: readText(searchParams, 'tag'),
    readingTime: readText(searchParams, 'reading'),
  };
  if (!text.title || !text.site) {
    return new Response('Missing required title or site parameter', { status: 400 });
  }

  try {
    const [fonts, cjkFonts, background, icon, avatar] = await Promise.all([
      theme.loadFonts(themeContext),
      theme.coversCjk?.(themeContext) ? [] : loadCjkFonts(Object.values(text).join('')),
      // An image that fails any check is dropped and the card renders without it.
      loadRemoteImage(searchParams.has('image') ? reconstructImageUrl(searchParams) : null),
      loadRemoteImage(searchParams.get('icon')),
      loadRemoteImage(searchParams.get('avatar')),
    ]);

    const props = {
      ...text,
      accent: readAccent(searchParams.get('accent')),
      imageSrc: background.dataUrl,
      iconSrc: icon.dataUrl,
      avatarSrc: avatar.dataUrl,
    };

    console.info(
      'og.request',
      JSON.stringify({
        routeKey,
        userAgent: request.headers.get('user-agent') || '',
        theme: themeName,
        title: props.title.slice(0, 80),
        site: props.site.slice(0, 80),
        imageHost: background.host,
        imageRejection: searchParams.has('image') ? background.rejection : null,
        iconRejection: searchParams.has('icon') ? icon.rejection : null,
        avatarRejection: searchParams.has('avatar') ? avatar.rejection : null,
        urlLength: request.url.length,
      })
    );

    return new ImageResponse(await theme.render(props, themeContext), {
      width: 1200,
      height: 630,
      fonts: [...fonts, ...cjkFonts],
      headers: {
        // A transient image failure is cached for 5 minutes only; see og-cache-control.ts.
        'Cache-Control': ogCacheControl(searchParams, [background, icon, avatar]),
      },
    });
  } catch (error) {
    console.error('OG Image generation failed:', error);
    return new Response('Internal Error', { status: 500 });
  }
}

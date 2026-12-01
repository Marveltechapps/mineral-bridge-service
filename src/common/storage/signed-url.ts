import { createHmac } from 'node:crypto';
import { loadEnv } from '../../config/env.js';
import { addMs, now } from '../utils/clock.js';
import { safeEqual } from '../utils/crypto.js';

export type SignedUrl = { url: string; expiresAt: Date; expiresIn: number };

function sign(payload: string): string {
  return createHmac('sha256', loadEnv().WS_TOKEN_SECRET).update(payload).digest('base64url');
}

/**
 * Short-lived signed URL for private objects. The default driver is "local": the URL points at the
 * API's own file route; with `STORAGE_DRIVER=s3` replace this with a presigned S3 GET.
 */
export function createSignedUrl(
  kind: 'file' | 'order-doc' | 'contract' | 'lc-doc',
  id: string,
  ttlSeconds?: number,
  baseUrl?: string,
): SignedUrl {
  const env = loadEnv();
  const ttl = ttlSeconds ?? env.STORAGE_SIGNED_URL_TTL_SECONDS;
  const expiresAt = addMs(now(), ttl * 1000);
  const exp = Math.floor(expiresAt.getTime() / 1000);
  const sig = sign(`${kind}:${id}:${exp}`);
  const base = (baseUrl || env.PUBLIC_API_BASE_URL).replace(/\/$/, '');
  const url = `${base}/v1/files/signed/${kind}/${encodeURIComponent(id)}?exp=${exp}&sig=${sig}`;
  return { url, expiresAt, expiresIn: ttl };
}

type HeaderRequest = {
  protocol: string;
  get(name: string): string | undefined;
  headers: { [key: string]: string | string[] | undefined };
};

/** Signed links use the host the client already called, when the configured public origin is loopback. */
export function apiBaseFromRequest(req: HeaderRequest): string {
  const configured = loadEnv().PUBLIC_API_BASE_URL.replace(/\/$/, '');
  let hostName = '';
  try {
    hostName = new URL(configured).hostname.toLowerCase();
  } catch {
    hostName = '';
  }
  const loopback = hostName === 'localhost' || hostName === '127.0.0.1' || hostName === '::1' || hostName === '0.0.0.0';
  if (!loopback) return configured;
  const forwardedHost = String(req.headers['x-forwarded-host'] ?? '').split(',')[0]?.trim();
  const host = forwardedHost || req.get('host') || '';
  if (!host) return configured;
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim();
  const proto = forwardedProto || req.protocol || 'http';
  return `${proto}://${host}`;
}

export function verifySignedUrl(kind: string, id: string, exp: number, sig: string): boolean {
  if (!Number.isFinite(exp) || exp * 1000 < now().getTime()) return false;
  return safeEqual(sign(`${kind}:${id}:${exp}`), sig);
}

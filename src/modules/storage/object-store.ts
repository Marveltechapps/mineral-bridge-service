import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { loadEnv } from '../../config/env.js';
import { bucketForRecord, type BucketHint, type StorageBucketType } from './buckets.js';
import { absoluteStoragePath, openStoredFile, writeStoredFile } from './storage.service.js';
import {
  deleteAdminFile,
  deleteUserFile,
  getAdminFile,
  getUserFile,
  uploadAdminFile,
  uploadUserFile,
} from './s3.store.js';

export interface StoredRef extends BucketHint {
  storageKey: string;
  storageProvider?: 'local' | 's3' | string | null;
}

export interface PutResult {
  provider: 'local' | 's3';
  bytes: number;
  checksum: string;
  bucketType: StorageBucketType;
}

function sha256(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

function localExists(key: string): boolean {
  try {
    return existsSync(absoluteStoragePath(key));
  } catch {
    return false;
  }
}

/** Writes bytes to the bucket selected by the caller. The storage driver decides local disk or S3. */
export async function putStoredBytes(input: {
  bucket: StorageBucketType;
  key: string;
  body: Buffer;
  contentType: string;
}): Promise<PutResult> {
  const checksum = sha256(input.body);
  if (loadEnv().STORAGE_DRIVER === 's3') {
    if (input.bucket === 'ADMIN') await uploadAdminFile(input.key, input.body, input.contentType);
    else await uploadUserFile(input.key, input.body, input.contentType);
    return { provider: 's3', bytes: input.body.length, checksum, bucketType: input.bucket };
  }
  await writeStoredFile(input.key, input.body);
  return { provider: 'local', bytes: input.body.length, checksum, bucketType: input.bucket };
}

export async function deleteStoredBytes(input: { bucket: StorageBucketType; key: string; provider?: string | null }): Promise<void> {
  const driver = input.provider ?? loadEnv().STORAGE_DRIVER;
  if (driver === 's3') {
    if (input.bucket === 'ADMIN') await deleteAdminFile(input.key);
    else await deleteUserFile(input.key);
    return;
  }
  const { rm } = await import('node:fs/promises');
  if (!localExists(input.key)) return;
  await rm(absoluteStoragePath(input.key), { force: true });
}

/** Opens the object named by metadata. S3 records are read from the recorded bucket. Local files stay on disk. */
export async function openStoredObject(file: StoredRef): Promise<Readable> {
  if (file.storageProvider === 's3') {
    const bucket = bucketForRecord(file);
    const opened = bucket === 'ADMIN' ? await getAdminFile(file.storageKey) : await getUserFile(file.storageKey);
    return opened.stream;
  }
  if (localExists(file.storageKey)) return openStoredFile(file.storageKey);
  if (loadEnv().STORAGE_DRIVER === 's3') {
    const bucket = bucketForRecord(file);
    const opened = bucket === 'ADMIN' ? await getAdminFile(file.storageKey) : await getUserFile(file.storageKey);
    return opened.stream;
  }
  return openStoredFile(file.storageKey);
}

export async function readStoredBytes(file: StoredRef): Promise<Buffer> {
  const stream = await openStoredObject(file);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export function storedObjectReady(file: StoredRef & { bytes?: number; deletedAt?: Date | null; uploadStatus?: string | null }): boolean {
  if (!file.storageKey || file.deletedAt || !(file.bytes && file.bytes > 0)) return false;
  if (file.uploadStatus === 'failed' || file.uploadStatus === 'pending') return false;
  if (file.storageProvider === 's3') return true;
  return localExists(file.storageKey);
}

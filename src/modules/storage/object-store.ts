import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { loadEnv } from '../../config/env.js';
import { bucketForRecord, type BucketHint, type StorageBucketType } from './buckets.js';
import { absoluteStoragePath, openStoredFile, writeStoredFile } from './storage.service.js';
import { AppError } from '../../common/errors/app-error.js';
import {
  deleteAdminFile,
  deleteUserFile,
  getAdminFile,
  getUserFile,
  headStoredFile,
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

function otherBucket(bucket: StorageBucketType): StorageBucketType {
  return bucket === 'ADMIN' ? 'USER' : 'ADMIN';
}

async function openBucket(bucket: StorageBucketType, key: string): Promise<Readable | null> {
  try {
    const opened = bucket === 'ADMIN' ? await getAdminFile(key) : await getUserFile(key);
    return opened.stream;
  } catch (err) {
    if (err instanceof AppError && (err.status === 404 || err.code === 'file/not-found')) return null;
    throw err;
  }
}

/**
 * Opens the object named by metadata.
 * A completed upload is readable from the local disk or from either private bucket.
 * Older rows omit storageProvider, and some customer objects were stored on the admin bucket.
 */
export async function openStoredObject(file: StoredRef): Promise<Readable> {
  const onDisk = localExists(file.storageKey);
  if (onDisk && file.storageProvider !== 's3') return openStoredFile(file.storageKey);
  if (file.storageProvider === 's3' || loadEnv().STORAGE_DRIVER === 's3') {
    const primary = bucketForRecord(file);
    const fromPrimary = await openBucket(primary, file.storageKey);
    if (fromPrimary) return fromPrimary;
    const fromOther = await openBucket(otherBucket(primary), file.storageKey);
    if (fromOther) return fromOther;
  }
  if (onDisk) return openStoredFile(file.storageKey);
  return openStoredFile(file.storageKey);
}

export async function readStoredBytes(file: StoredRef): Promise<Buffer> {
  const stream = await openStoredObject(file);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

type ReadyFile = StoredRef & { bytes?: number; deletedAt?: Date | null; uploadStatus?: string | null };

function completedUpload(file: ReadyFile | null | undefined): file is ReadyFile {
  return Boolean(file?.storageKey) && !file?.deletedAt && Boolean(file?.bytes && file.bytes > 0) && file?.uploadStatus !== 'failed' && file?.uploadStatus !== 'pending';
}

export function storedObjectReady(file: ReadyFile): boolean {
  if (!completedUpload(file)) return false;
  if (file.storageProvider === 's3') return true;
  return localExists(file.storageKey);
}

/** True when the bytes can actually be streamed. Checks disk, then both private buckets. */
export async function storedObjectReadable(file: ReadyFile): Promise<boolean> {
  if (!completedUpload(file)) return false;
  if (localExists(file.storageKey)) return true;
  if (file.storageProvider !== 's3' && loadEnv().STORAGE_DRIVER !== 's3') return false;
  const primary = bucketForRecord(file);
  if (await headStoredFile(primary, file.storageKey)) return true;
  return headStoredFile(otherBucket(primary), file.storageKey);
}

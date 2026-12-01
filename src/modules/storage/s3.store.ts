import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../config/logger.js';
import { loadEnv } from '../../config/env.js';
import { assertStorageKey, type StorageBucketType } from './buckets.js';

export interface StoredUpload {
  bucket: string;
  bucketType: StorageBucketType;
  key: string;
  bytes: number;
  checksum: string;
  contentType: string;
}

let client: S3Client | null = null;

export function resetS3Client(): void {
  client = null;
}

function s3(): S3Client {
  if (client) return client;
  const env = loadEnv();
  const region = env.S3_REGION?.trim();
  if (!region) {
    throw new AppError({
      status: 503,
      code: 'storage/not-configured',
      message: 'File storage is not configured.',
    });
  }
  const keyId = env.S3_ACCESS_KEY_ID?.trim();
  const secret = env.S3_SECRET_ACCESS_KEY?.trim();
  if ((keyId && !secret) || (!keyId && secret)) {
    throw new AppError({
      status: 503,
      code: 'storage/not-configured',
      message: 'File storage is not configured.',
    });
  }
  client = new S3Client({
    region,
    ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}),
    // Omit credentials when both are empty so the default provider chain (IAM role) is used.
    ...(keyId && secret ? { credentials: { accessKeyId: keyId, secretAccessKey: secret } } : {}),
  });
  return client;
}

function bucketName(type: StorageBucketType): string {
  const env = loadEnv();
  const name = (type === 'USER' ? env.S3_BUCKET_USER : env.S3_BUCKET_ADMIN)?.trim();
  if (!name) {
    throw new AppError({
      status: 503,
      code: 'storage/not-configured',
      message: 'File storage is not configured.',
    });
  }
  return name;
}

function checksumOf(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

async function put(type: StorageBucketType, key: string, body: Buffer, contentType: string): Promise<StoredUpload> {
  assertStorageKey(key);
  const bucket = bucketName(type);
  try {
    await s3().send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType || 'application/octet-stream',
        ContentLength: body.length,
        // No ACL. The object stays private to the bucket policy.
      }),
    );
  } catch (err) {
    logger.error({ err, bucketType: type, key }, 's3 put failed');
    throw new AppError({
      status: 503,
      code: 'storage/unavailable',
      message: 'File storage is unavailable.',
    });
  }
  return { bucket, bucketType: type, key, bytes: body.length, checksum: checksumOf(body), contentType };
}

async function get(type: StorageBucketType, key: string): Promise<{ stream: Readable; contentType?: string; bytes?: number }> {
  assertStorageKey(key);
  const bucket = bucketName(type);
  try {
    const out = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const body = out.Body;
    if (!body || typeof (body as Readable).pipe !== 'function') {
      throw new AppError({ status: 404, code: 'file/not-found', message: 'File not found' });
    }
    return {
      stream: body as Readable,
      contentType: out.ContentType,
      bytes: out.ContentLength,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const name = (err as { name?: string }).name;
    if (name === 'NoSuchKey' || name === 'NotFound' || err instanceof NoSuchKey) {
      throw new AppError({ status: 404, code: 'file/not-found', message: 'File not found' });
    }
    logger.error({ err, bucketType: type, key }, 's3 get failed');
    throw new AppError({ status: 503, code: 'storage/unavailable', message: 'File storage is unavailable.' });
  }
}

async function remove(type: StorageBucketType, key: string): Promise<void> {
  assertStorageKey(key);
  const bucket = bucketName(type);
  try {
    await s3().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'NoSuchKey' || name === 'NotFound') return;
    logger.error({ err, bucketType: type, key }, 's3 delete failed');
    throw new AppError({ status: 503, code: 'storage/unavailable', message: 'File storage is unavailable.' });
  }
}

export function uploadUserFile(key: string, body: Buffer, contentType: string): Promise<StoredUpload> {
  return put('USER', key, body, contentType);
}

export function uploadAdminFile(key: string, body: Buffer, contentType: string): Promise<StoredUpload> {
  return put('ADMIN', key, body, contentType);
}

export function getUserFile(key: string) {
  return get('USER', key);
}

export function getAdminFile(key: string) {
  return get('ADMIN', key);
}

export function deleteUserFile(key: string): Promise<void> {
  return remove('USER', key);
}

export function deleteAdminFile(key: string): Promise<void> {
  return remove('ADMIN', key);
}

export async function headStoredFile(type: StorageBucketType, key: string): Promise<boolean> {
  assertStorageKey(key);
  try {
    await s3().send(new HeadObjectCommand({ Bucket: bucketName(type), Key: key }));
    return true;
  } catch (err) {
    const name = (err as { name?: string }).name;
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (name === 'NotFound' || name === 'NoSuchKey' || status === 404) return false;
    logger.error({ err, bucketType: type, key }, 's3 head failed');
    return false;
  }
}

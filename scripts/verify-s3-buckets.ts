/**
 * Uploads a 1x1 PNG to each bucket under a healthcheck prefix, reads it back, checks the
 * checksum, and deletes it. Does not connect to MongoDB.
 */
import { createHash } from 'node:crypto';
import { loadEnv, resetEnvCache } from '../src/config/env.js';
import {
  deleteAdminFile,
  deleteUserFile,
  getAdminFile,
  getUserFile,
  resetS3Client,
  uploadAdminFile,
  uploadUserFile,
} from '../src/modules/storage/s3.store.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

async function readAll(stream: AsyncIterable<Uint8Array | Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function main(): Promise<void> {
  resetEnvCache();
  resetS3Client();
  const env = loadEnv();
  if (!env.S3_BUCKET_USER || !env.S3_BUCKET_ADMIN || !env.S3_REGION) {
    throw new Error('S3_BUCKET_USER, S3_BUCKET_ADMIN and AWS_REGION are required.');
  }
  const stamp = `healthcheck/${Date.now()}`;
  const userKey = `${stamp}/user.png`;
  const adminKey = `${stamp}/admin.png`;
  const expected = createHash('sha256').update(PNG).digest('hex');
  const user = await uploadUserFile(userKey, PNG, 'image/png');
  const admin = await uploadAdminFile(adminKey, PNG, 'image/png');
  if (user.bucket !== env.S3_BUCKET_USER) throw new Error('Customer upload did not use S3_BUCKET_USER.');
  if (admin.bucket !== env.S3_BUCKET_ADMIN) throw new Error('Admin upload did not use S3_BUCKET_ADMIN.');
  if (user.bucket === admin.bucket) throw new Error('User and admin buckets must be different.');
  const userBytes = await readAll((await getUserFile(userKey)).stream);
  const adminBytes = await readAll((await getAdminFile(adminKey)).stream);
  if (!userBytes.equals(PNG) || createHash('sha256').update(userBytes).digest('hex') !== expected) {
    throw new Error('Customer object checksum did not match.');
  }
  if (!adminBytes.equals(PNG) || createHash('sha256').update(adminBytes).digest('hex') !== expected) {
    throw new Error('Admin object checksum did not match.');
  }
  await deleteUserFile(userKey);
  await deleteAdminFile(adminKey);
  console.log(JSON.stringify({
    ok: true,
    userBucket: user.bucket,
    adminBucket: admin.bucket,
    region: env.S3_REGION,
    userKey,
    adminKey,
    deleted: true,
  }));
}

void main().catch((err) => {
  const message = err instanceof Error ? err.message : 'S3 verification failed';
  console.error(message);
  process.exitCode = 1;
});

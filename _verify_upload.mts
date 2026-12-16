import { config } from 'dotenv';
config();

import { S3Client, HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import mongoose from 'mongoose';
import { putStoredBytes, openStoredObject, storedObjectReady, storedObjectReadable } from './src/modules/storage/object-store.ts';
import { buildStorageKey } from './src/modules/storage/buckets.ts';
import { sniffMime } from './src/modules/kyc/kyc.file-store.ts';

const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGfAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAQUCf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Bf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Bf//Z',
  'base64',
);

const ownerId = '6b0acaa0983ca5f358f7c592';
const fileId = `fil_verify${Date.now().toString(36)}`;
const key = buildStorageKey({
  bucket: 'USER',
  ownerId,
  fileId,
  filename: 'sell-verify.jpg',
  purpose: 'sell_photo',
});

console.log('sniff', sniffMime(jpeg));
console.log('key', key);

const t0 = Date.now();
const stored = await putStoredBytes({ bucket: 'USER', key, body: jpeg, contentType: 'image/jpeg' });
console.log('put', stored, 'ms', Date.now() - t0);

const file = {
  storageKey: key,
  storageProvider: stored.provider,
  storageBucketType: 'USER' as const,
  bytes: stored.bytes,
  uploadStatus: 'complete',
};

console.log('ready', storedObjectReady(file));
const t1 = Date.now();
console.log('readable', await storedObjectReadable(file), 'ms', Date.now() - t1);

const t2 = Date.now();
const stream = await openStoredObject(file);
const chunks: Buffer[] = [];
for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
console.log('open', Buffer.concat(chunks).length, 'ms', Date.now() - t2);

// Confirm physical object in mineralbridge-user-images
const region = process.env.AWS_REGION || process.env.S3_REGION!;
const s3 = new S3Client({
  region,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || process.env.S3_SECRET_ACCESS_KEY!,
  },
});
await s3.send(new HeadObjectCommand({ Bucket: process.env.S3_BUCKET_USER!, Key: key }));
const got = await s3.send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET_USER!, Key: key }));
console.log('s3_bucket', process.env.S3_BUCKET_USER, 'contentType', got.ContentType, 'len', got.ContentLength);

// Timing: describeAdminFiles-style readiness for recent sell photos (metadata trust vs HEAD)
await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI!);
const recent = await mongoose.connection.db!.collection('cust_file_objects').find({
  purpose: 'sell_photo',
  storageProvider: 's3',
  bytes: { $gt: 0 },
}).sort({ _id: -1 }).limit(20).toArray();

const tHead = Date.now();
let headOk = 0;
for (const f of recent) {
  if (await storedObjectReadable(f as never)) headOk += 1;
}
const headMs = Date.now() - tHead;

const tMeta = Date.now();
let metaOk = 0;
for (const f of recent) {
  if (storedObjectReady(f as never) && f.storageProvider === 's3') metaOk += 1;
}
const metaMs = Date.now() - tMeta;
console.log(JSON.stringify({ sample: recent.length, headOk, headMs, metaOk, metaMs }));

await mongoose.disconnect();
console.log('VERIFY_OK');

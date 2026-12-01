/**
 * Copies files already on local disk into the user or admin bucket.
 * Original files are not deleted. Database rows are updated only with --apply,
 * and only when the database name is not mineral_bridge unless --confirm-production is set.
 *
 * Usage:
 *   npx tsx scripts/migrate-uploads-to-s3.ts
 *   npx tsx scripts/migrate-uploads-to-s3.ts --apply
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import mongoose from 'mongoose';
import { loadEnv } from '../src/config/env.js';
import { bucketForRecord, type StorageBucketType } from '../src/modules/storage/buckets.js';
import { headStoredFile, uploadAdminFile, uploadUserFile } from '../src/modules/storage/s3.store.js';
import { FileModel } from '../src/models/file.model.js';
import { FileObject } from '../src/models/platform.models.js';

interface FoundFile {
  absolute: string;
  key: string;
  bytes: number;
}

async function walk(dir: string, root: string, out: FoundFile[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full, root, out);
      continue;
    }
    if (!entry.isFile() || entry.name === '.gitkeep') continue;
    const info = await stat(full);
    if (info.size === 0) continue;
    const key = path.relative(root, full).split(path.sep).join('/');
    out.push({ absolute: full, key, bytes: info.size });
  }
}

function checksum(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const confirmProduction = process.argv.includes('--confirm-production');
  const env = loadEnv();
  const root = path.resolve(env.STORAGE_LOCAL_ROOT);
  const found: FoundFile[] = [];
  await walk(root, root, found);
  const report = {
    root,
    found: found.length,
    migrated: [] as string[],
    alreadyPresent: [] as string[],
    missingRecord: [] as string[],
    failed: [] as { key: string; reason: string }[],
    adminMetadata: 0,
    skippedDatabase: false,
  };
  if (found.length === 0) {
    console.log(JSON.stringify({ ...report, note: 'No local files to migrate. Originals were not touched.' }, null, 2));
    return;
  }
  if (!env.S3_BUCKET_USER || !env.S3_BUCKET_ADMIN || !env.S3_REGION) {
    console.log(JSON.stringify({ ...report, note: 'S3 buckets or region are not configured. Nothing was uploaded.' }, null, 2));
    return;
  }

  const dbName = (() => {
    try {
      return new URL(env.MONGODB_URI.replace('mongodb+srv://', 'https://').replace('mongodb://', 'http://')).pathname.replace(/^\//, '').split('?')[0];
    } catch {
      return '';
    }
  })();
  const production = dbName === 'mineral_bridge';
  if (apply && production && !confirmProduction) {
    report.skippedDatabase = true;
  }

  if (apply && !(production && !confirmProduction)) {
    await mongoose.connect(env.MONGODB_URI);
  }

  for (const file of found) {
    const body = await readFile(file.absolute);
    const sum = checksum(body);
    let bucket: StorageBucketType = 'USER';
    let contentType = 'application/octet-stream';
    let record: 'cust' | 'admin' | 'none' = 'none';
    if (mongoose.connection.readyState === 1) {
      const customer = await FileModel.findOne({ storageKey: file.key }).lean();
      const admin = customer ? null : await FileObject.findOne({ storageKey: file.key }).lean();
      if (customer) {
        record = 'cust';
        bucket = bucketForRecord(customer);
        contentType = customer.contentType || contentType;
      } else if (admin) {
        record = 'admin';
        bucket = bucketForRecord({
          storageBucketType: admin.storageBucketType,
          storageKey: admin.storageKey,
          owner: admin.owner,
        });
        contentType = admin.mimeType || admin.contentType || contentType;
      } else {
        bucket = bucketForRecord({ storageKey: file.key });
        report.missingRecord.push(file.key);
      }
    } else {
      bucket = bucketForRecord({ storageKey: file.key });
      report.missingRecord.push(file.key);
    }

    if (!apply) continue;
    try {
      if (await headStoredFile(bucket, file.key)) {
        report.alreadyPresent.push(file.key);
      } else if (bucket === 'ADMIN') {
        const stored = await uploadAdminFile(file.key, body, contentType);
        if (stored.checksum !== sum) throw new Error('checksum mismatch after admin upload');
        if (!(await headStoredFile('ADMIN', file.key))) throw new Error('admin object not readable after upload');
        report.migrated.push(file.key);
      } else {
        const stored = await uploadUserFile(file.key, body, contentType);
        if (stored.checksum !== sum) throw new Error('checksum mismatch after user upload');
        if (!(await headStoredFile('USER', file.key))) throw new Error('user object not readable after upload');
        report.migrated.push(file.key);
      }
      if (mongoose.connection.readyState === 1 && (record === 'cust' || record === 'admin')) {
        const patch = {
          storageProvider: 's3',
          storageBucketType: bucket,
          checksum: sum,
          uploadStatus: 'complete',
          fileSize: body.length,
          contentType,
        };
        if (record === 'cust') {
          await FileModel.updateOne({ storageKey: file.key }, { $set: patch });
        }
        const adminPatch = await FileObject.updateMany({ storageKey: file.key }, { $set: patch });
        if (adminPatch.matchedCount > 0) report.adminMetadata = (report.adminMetadata ?? 0) + adminPatch.modifiedCount;
      }
    } catch (err) {
      report.failed.push({ key: file.key, reason: err instanceof Error ? err.message : 'upload failed' });
    }
  }

  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  console.log(JSON.stringify({
    found: report.found,
    migrated: report.migrated.length,
    alreadyPresent: report.alreadyPresent.length,
    missingRecord: report.missingRecord.length,
    failed: report.failed,
    adminMetadata: report.adminMetadata,
    skippedDatabase: report.skippedDatabase,
    mode: apply ? 'apply' : 'dry-run',
    note: 'Local files were not deleted.',
  }));
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'migration failed');
  process.exitCode = 1;
});

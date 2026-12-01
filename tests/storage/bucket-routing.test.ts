import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildStorageKey, bucketForRecord } from '../../src/modules/storage/buckets.js';
import { listingPhotoFileIds } from '../../src/integration/customer-admin.bridge.js';
import { startMemoryReplSet, stopMemoryReplSet } from '../setup.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

describe('storage bucket routing', () => {
  it('puts customer and admin objects on different key prefixes', () => {
    const userKey = buildStorageKey({
      bucket: 'USER',
      ownerId: 'usr_1',
      fileId: 'fil_1',
      filename: 'id front.png',
      purpose: 'kyc',
      area: 'kyc',
    });
    const adminKey = buildStorageKey({
      bucket: 'ADMIN',
      ownerId: 'stf_1',
      fileId: 'fil_2',
      filename: 'ore.png',
      purpose: 'listing-photo',
      area: 'catalogue-product',
    });
    expect(userKey).toBe('customers/usr_1/kyc/fil_1/id_front.png');
    expect(adminKey).toBe('catalogue/products/fil_2/ore.png');
    expect(userKey.startsWith('catalogue/')).toBe(false);
    expect(adminKey.startsWith('customers/')).toBe(false);
  });

  it('ignores an admin area on a customer upload', () => {
    const key = buildStorageKey({
      bucket: 'USER',
      ownerId: 'usr_1',
      fileId: 'fil_3',
      filename: 'a.png',
      purpose: 'kyc',
      area: 'catalogue-product',
    });
    expect(key.startsWith('customers/usr_1/kyc/')).toBe(true);
  });

  it('classifies staff catalogue rows as admin and customer rows as user', () => {
    expect(bucketForRecord({ uploadedBy: { kind: 'staff' }, storageKey: 'cust/old/a.jpg' })).toBe('ADMIN');
    expect(bucketForRecord({ purpose: 'kyc', storageKey: 'kyc/user/a.jpg' })).toBe('USER');
    expect(bucketForRecord({ storageBucketType: 'USER', uploadedBy: { kind: 'staff' } })).toBe('USER');
  });

  it('keeps listing photo ids, including a bare string', () => {
    expect(listingPhotoFileIds({ photos: [{ fileId: 'fil_a' }] })).toEqual(['fil_a']);
    expect(listingPhotoFileIds({ photos: ['fil_b', { fileId: 'fil_b' }] })).toEqual(['fil_b']);
  });
});

describe('upload metadata', () => {
  let storageRoot = '';

  beforeAll(async () => {
    await startMemoryReplSet('mb_storage_routing');
    storageRoot = mkdtempSync(path.join(os.tmpdir(), 'mb-storage-'));
    process.env.STORAGE_LOCAL_ROOT = storageRoot;
    process.env.STORAGE_DRIVER = 'local';
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    const { resetEnvCache } = await import('../../src/config/env.js');
    resetEnvCache();
    const { connectDatabase } = await import('../../src/config/database.js');
    await connectDatabase();
  }, 120_000);

  afterAll(async () => {
    await mongoose.disconnect();
    await stopMemoryReplSet();
    if (storageRoot) rmSync(storageRoot, { recursive: true, force: true });
  });

  it('stores a customer file in the user area and an admin file in the catalogue area', async () => {
    const { uploadsService } = await import('../../src/modules/uploads/uploads.service.js');
    const { FileModel } = await import('../../src/models/file.model.js');
    const { existsSync } = await import('node:fs');
    const { absoluteStoragePath } = await import('../../src/modules/storage/storage.service.js');

    const customer = await uploadsService.createTarget('usr_customer', {
      purpose: 'kyc',
      filename: 'front.png',
      contentType: 'image/png',
      bytes: PNG.length,
    });
    await uploadsService.receive(customer.file._id, PNG, 'image/png');
    const storedCustomer = await FileModel.findById(customer.file._id).lean();
    expect(storedCustomer?.storageBucketType).toBe('USER');
    expect(storedCustomer?.storageKey.startsWith('customers/usr_customer/kyc/')).toBe(true);
    expect(storedCustomer?.uploadStatus).toBe('complete');
    expect(storedCustomer?.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(existsSync(absoluteStoragePath(storedCustomer!.storageKey))).toBe(true);

    const admin = await uploadsService.createTarget('stf_admin', {
      purpose: 'listing-photo',
      filename: 'lot.png',
      contentType: 'image/png',
      bytes: PNG.length,
      refType: 'product',
      refId: 'prd_1',
    }, { bucket: 'ADMIN', area: 'catalogue-product' });
    await uploadsService.receive(admin.file._id, PNG, 'image/png');
    const storedAdmin = await FileModel.findById(admin.file._id).lean();
    expect(storedAdmin?.storageBucketType).toBe('ADMIN');
    expect(storedAdmin?.storageKey.startsWith('catalogue/products/')).toBe(true);
    expect(storedAdmin?.storageProvider).toBe('local');
  });

  it('treats a completed upload on disk as readable even when the provider was never recorded', async () => {
    const { writeStoredFile } = await import('../../src/modules/storage/storage.service.js');
    const { storedObjectReadable, storedObjectReady } = await import('../../src/modules/storage/object-store.js');
    const key = 'cust/usr_legacy/fil_photo/gold.jfif';
    await writeStoredFile(key, PNG);
    const row = { storageKey: key, bytes: PNG.length, storageProvider: null as const, uploadStatus: null as const };
    expect(storedObjectReady(row)).toBe(true);
    expect(await storedObjectReadable(row)).toBe(true);
    expect(await storedObjectReadable({ storageKey: 'cust/missing/fil_gone/gold.jfif', bytes: 10 })).toBe(false);
  });

  it('does not keep a file row when the bytes are not a real image', async () => {
    const { uploadsService } = await import('../../src/modules/uploads/uploads.service.js');
    const { FileModel } = await import('../../src/models/file.model.js');
    const target = await uploadsService.createTarget('usr_customer', {
      purpose: 'sell_photo',
      filename: 'fake.png',
      contentType: 'image/png',
      bytes: 11,
    });
    await expect(uploadsService.receive(target.file._id, Buffer.from('not-an-image'), 'image/png')).rejects.toMatchObject({
      code: 'upload/unsupported-type',
    });
    expect(await FileModel.findById(target.file._id).lean()).toBeNull();
  });
});

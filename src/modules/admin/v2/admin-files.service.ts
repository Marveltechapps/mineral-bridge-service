import type { Readable } from 'node:stream';
import path from 'node:path';
import { FileModel } from '../../../models/file.model.js';
import type { IFileObject } from '../../../models/file.model.js';
import { KycDocumentModel } from '../../kyc/kyc.model.js';
import { isKycStorageKey } from '../../storage/buckets.js';
import { openStoredObject, storedObjectReadable, storedObjectReady } from '../../storage/object-store.js';
import { absoluteStoragePath, openStoredFile } from '../../storage/storage.service.js';
import { loadEnv } from '../../../config/env.js';
import { existsSync } from 'node:fs';

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

export function storageKeyReady(storageKey: string | undefined | null): boolean {
  if (!storageKey) return false;
  try {
    return existsSync(absoluteStoragePath(storageKey));
  } catch {
    return false;
  }
}

async function readableCopy(file: IFileObject | null | undefined): Promise<IFileObject | null> {
  if (!file) return null;
  // Completed S3 uploads are ready without a per-file HEAD. Console polls were HEADing every
  // sell/KYC object on every refresh, which slowed the admin API and falsely marked files unavailable.
  // Trust completed rows even when storageProvider was not backfilled on older uploads.
  if (storedObjectReady(file) && file.storageProvider === 's3') return file;
  if (file.storageKey && file.bytes > 0 && !file.deletedAt && file.uploadStatus !== 'failed' && file.uploadStatus !== 'pending'
    && (file.storageProvider === 's3' || loadEnv().STORAGE_DRIVER === 's3')) {
    return file;
  }
  if (await storedObjectReadable(file)) return file;
  if (!file.checksum || !file.ownerId || !(file.bytes > 0)) return null;
  const siblings = await FileModel.find({
    ownerId: file.ownerId,
    checksum: file.checksum,
    bytes: { $gt: 0 },
    _id: { $ne: file._id },
    deletedAt: null,
  }).lean();
  for (const sibling of siblings) {
    if (storedObjectReady(sibling) && sibling.storageProvider === 's3') return sibling;
    if (await storedObjectReadable(sibling)) return sibling;
  }
  return null;
}

function kycCaptureKey(userId: string, fileId: string, mimeType?: string): string | null {
  const hinted = mimeType ? EXT_BY_MIME[mimeType.split(';')[0]!.trim().toLowerCase()] : '';
  const exts = hinted ? [hinted] : ['jpg', 'jpeg', 'png', 'webp', 'pdf'];
  for (const ext of exts) {
    const key = path.posix.join('kyc', userId, `${fileId}.${ext}`);
    if (storageKeyReady(key)) return key;
  }
  return null;
}

export interface AdminFileView {
  fileId: string;
  filename: string;
  contentType: string;
  bytes: number;
  ready: boolean;
  kyc: boolean;
  url: string;
}

export async function describeAdminFiles(fileIds: string[]): Promise<Map<string, AdminFileView>> {
  const ids = [...new Set(fileIds.filter(Boolean))];
  const out = new Map<string, AdminFileView>();
  if (!ids.length) return out;
  const [stored, kycDocs] = await Promise.all([
    FileModel.find({ _id: { $in: ids } }).lean(),
    KycDocumentModel.find({ fileId: { $in: ids }, discardedAt: null }).select('fileId userId mimeType originalName').lean(),
  ]);
  const fileById = new Map(stored.map((file) => [file._id, file]));
  const kycById = new Map(kycDocs.map((doc) => [doc.fileId, doc]));
  await Promise.all(ids.map(async (fileId) => {
    const file = fileById.get(fileId);
    const kyc = kycById.get(fileId);
    const kycFile = Boolean(kyc) || file?.purpose === 'kyc' || file?.refType === 'kyc' || isKycStorageKey(file?.storageKey);
    const source = await readableCopy(file ?? null);
    const ready = Boolean(source) || (Boolean(kyc?.userId) && Boolean(kycCaptureKey(String(kyc?.userId), fileId, kyc?.mimeType || file?.contentType)));
    const contentType = source?.contentType || file?.contentType || kyc?.mimeType || 'application/octet-stream';
    out.set(fileId, {
      fileId,
      filename: file?.filename || kyc?.originalName || fileId,
      contentType,
      bytes: source?.bytes || file?.bytes || 0,
      ready,
      kyc: Boolean(kycFile),
      url: ready ? `/v2/admin/files/${encodeURIComponent(fileId)}/content` : '',
    });
  }));
  return out;
}

export async function openAdminFile(fileId: string): Promise<{
  contentType: string;
  filename: string;
  bytes: number;
  kyc: boolean;
  stream: Readable;
} | null> {
  const file = await FileModel.findById(fileId).lean();
  const kyc = await KycDocumentModel.findOne({ fileId, discardedAt: null }).select('userId mimeType originalName').lean();
  const kycFile = Boolean(kyc) || file?.purpose === 'kyc' || file?.refType === 'kyc' || isKycStorageKey(file?.storageKey);
  const source = await readableCopy(file);
  if (source) {
    return {
      contentType: file?.contentType || source.contentType || 'application/octet-stream',
      filename: file?.filename || source.filename || fileId,
      bytes: source.bytes || file?.bytes || 0,
      kyc: kycFile,
      stream: await openStoredObject(source),
    };
  }
  if (kyc?.userId) {
    const key = kycCaptureKey(String(kyc.userId), fileId, kyc.mimeType || file?.contentType);
    if (key) {
      const stream = openStoredFile(key);
      return {
        contentType: kyc.mimeType || file?.contentType || 'application/octet-stream',
        filename: kyc.originalName || file?.filename || path.posix.basename(key),
        bytes: file?.bytes || 0,
        kyc: true,
        stream,
      };
    }
  }
  return null;
}

import { AppError, unprocessable } from '../../common/errors/app-error.js';
import { IdPrefixes, opaqueId } from '../../common/utils/ids.js';
import { loadEnv } from '../../config/env.js';
import { FileModel } from '../../models/file.model.js';
import { buildStorageKey } from '../storage/buckets.js';
import { deleteStoredBytes, putStoredBytes } from '../storage/object-store.js';
import type { KycDocKind } from './kyc.types.js';

export const KYC_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export type DetectedMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';

/** Trust the bytes, not the client-declared Content-Type. */
export function sniffMime(buffer: Buffer): DetectedMime | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** Mobile registry: `document/too-large` (>10 MB), `document/unsupported-type` (not PDF/JPG/PNG). */
export function validateKycUpload(kind: KycDocKind, buffer: Buffer): DetectedMime {
  if (buffer.length > KYC_MAX_UPLOAD_BYTES) {
    throw unprocessable('File is larger than 10 MB.', { file: 'Maximum size is 10 MB' }, 'document/too-large');
  }
  const mime = sniffMime(buffer);
  if (!mime || (kind === 'selfie' && mime === 'application/pdf')) {
    throw unprocessable(
      kind === 'selfie' ? 'A selfie must be a JPG or PNG image.' : 'Upload a PDF, JPG or PNG file.',
      { file: 'Unsupported file type' },
      'document/unsupported-type',
    );
  }
  return mime;
}

export interface StoredKycFile {
  fileId: string;
  sizeBytes: number;
  mimeType: DetectedMime;
}

export interface KycFileStore {
  save(input: { userId: string; buffer: Buffer; mimeType: DetectedMime }): Promise<StoredKycFile>;
}

const EXT: Record<DetectedMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

/**
 * Customer KYC bytes go to the user bucket (`S3_BUCKET_USER` when `STORAGE_DRIVER=s3`).
 * The file name is a server-generated id. The client-supplied name is never used as the key.
 * A failed write does not leave a file row.
 */
export class LocalKycFileStore implements KycFileStore {
  async save(input: { userId: string; buffer: Buffer; mimeType: DetectedMime }): Promise<StoredKycFile> {
    const env = loadEnv();
    const fileId = opaqueId(IdPrefixes.file);
    const filename = `capture.${EXT[input.mimeType]}`;
    const storageKey =
      env.STORAGE_DRIVER === 's3'
        ? buildStorageKey({
            bucket: 'USER',
            ownerId: input.userId,
            fileId,
            filename,
            purpose: 'kyc',
            area: 'kyc',
          })
        : `kyc/${input.userId}/${fileId}.${EXT[input.mimeType]}`;
    let written = false;
    try {
      const stored = await putStoredBytes({
        bucket: 'USER',
        key: storageKey,
        body: input.buffer,
        contentType: input.mimeType,
      });
      written = true;
      await FileModel.create({
        _id: fileId,
        ownerId: input.userId,
        owner: { type: 'user', id: input.userId },
        purpose: 'kyc',
        filename,
        contentType: input.mimeType,
        bytes: stored.bytes,
        fileSize: stored.bytes,
        storageKey,
        storageProvider: stored.provider,
        storageBucketType: 'USER',
        checksum: stored.checksum,
        uploadStatus: 'complete',
        visibility: 'private',
        refType: 'kyc',
        uploadedBy: { kind: 'user', id: input.userId },
        scan: { status: 'clean', at: new Date() },
      });
      return { fileId, sizeBytes: stored.bytes, mimeType: input.mimeType };
    } catch (err) {
      if (written) {
        await deleteStoredBytes({ bucket: 'USER', key: storageKey, provider: env.STORAGE_DRIVER }).catch(() => undefined);
      }
      await FileModel.deleteOne({ _id: fileId, uploadStatus: { $ne: 'complete' } }).catch(() => undefined);
      if (err instanceof AppError) throw err;
      throw new AppError({
        status: 503,
        code: 'server/unavailable',
        message: 'Document storage is not available right now.',
      });
    }
  }
}

let store: KycFileStore = new LocalKycFileStore();

export function getKycFileStore(): KycFileStore {
  return store;
}

export function setKycFileStore(next: KycFileStore): void {
  store = next;
}

/**
 * Web captures reference a `fileId` from `POST /uploads`. Until the files module exists the
 * default accepts only well-formed ids. Plug in the real ownership check with `setKycFileResolver`.
 * (`addDocument` additionally refuses a fileId already attached to another user's KYC record.)
 */
export type KycFileResolver = (userId: string, fileId: string) => Promise<boolean>;

let resolver: KycFileResolver = async (_userId, fileId) => /^fil_[A-Za-z0-9]{8,32}$/.test(fileId);

export function getKycFileResolver(): KycFileResolver {
  return resolver;
}

export function setKycFileResolver(next: KycFileResolver): void {
  resolver = next;
}

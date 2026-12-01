import { Router } from 'express';
import { forbidden, notFound } from '../../common/errors/app-error.js';
import { FileModel } from '../../models/file.model.js';
import { FileObject } from '../../models/platform.models.js';
import { openStoredObject, type StoredRef } from './object-store.js';
import { verifyFileSignature } from './storage.service.js';

/** Public signed-URL download target (the signature IS the credential; 5 min TTL). */
export const storageRouter = Router();

/**
 * Lot photos added from the console. Only a file marked public, attached to a product and still
 * live is served here. Everything else needs a signed URL.
 */
storageRouter.get('/storage/lot-media/:fileId', async (req, res, next) => {
  try {
    const file = await FileModel.findOne({
      _id: String(req.params.fileId),
      visibility: 'public',
      refType: 'product',
      deletedAt: null,
      bytes: { $gt: 0 },
    }).lean();
    if (!file || !file.contentType.startsWith('image/')) throw notFound('resource/not-found', 'File not found');
    const stream = await openStoredObject(file);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    stream.on('error', next);
    stream.pipe(res);
  } catch (err) {
    next(err);
  }
});

storageRouter.get('/storage/files/:fileId', async (req, res, next) => {
  try {
    const fileId = String(req.params.fileId);
    const exp = Number(req.query.exp);
    const disp = req.query.disp === 'attachment' ? 'attachment' : 'inline';
    if (!verifyFileSignature(fileId, exp, disp, String(req.query.sig ?? ''))) {
      throw forbidden('auth/forbidden', 'This link is invalid or has expired');
    }
    const adminFile = await FileObject.findOne({ fileId }).lean();
    const customerFile = adminFile ? null : await FileModel.findById(fileId).lean();
    if (!adminFile && !customerFile) throw notFound('resource/not-found', 'File not found');
    const ref: StoredRef = adminFile
      ? {
          storageKey: adminFile.storageKey,
          storageProvider: adminFile.storageProvider,
          storageBucketType: adminFile.storageBucketType,
          owner: adminFile.owner,
        }
      : customerFile!;
    const stream = await openStoredObject(ref);
    const contentType = adminFile
      ? adminFile.mimeType || adminFile.contentType || 'application/octet-stream'
      : customerFile!.contentType || 'application/octet-stream';
    const filename = adminFile ? adminFile.name : customerFile!.filename;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `${disp}; filename="${encodeURIComponent(filename)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    stream.on('error', next);
    stream.pipe(res);
  } catch (err) {
    next(err);
  }
});

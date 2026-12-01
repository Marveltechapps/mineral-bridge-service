import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { isValidObjectId, Types } from 'mongoose';
import { logger } from '../config/logger.js';
import { AppError } from '../common/errors/app-error.js';
import { loadEnv } from '../config/env.js';
import { FileModel } from '../models/file.model.js';
import { OrderModel } from '../models/order.model.js';
import type { IOrder } from '../models/order.model.js';
import { UserModel } from '../models/user.model.js';
import { ListingModel } from '../models/web-trade.model.js';
import type { IListing, ListingStatus } from '../models/web-trade.model.js';
import { quotedPriceToE4PerGram, unitPriceMinorPerGram } from '../common/utils/pricing-math.js';
import type { ClientSession } from 'mongoose';
import { KycDocument, KycSubmission, User } from '../models/people.models.js';
import { FileObject } from '../models/platform.models.js';
import { Order } from '../models/trading.models.js';
import { opaqueId } from '../common/utils/ids.js';
import { ORDER_STAGES, type OrderStage } from '../modules/admin/shared/enums.js';
import { docsFor, stagesFor } from '../modules/orders/order.stages.js';
import { reviewDocumentName, reviewDocumentSide } from '../modules/kyc/kyc.id-types.js';
import { KycDocumentModel, KycSubmissionModel } from '../modules/kyc/kyc.model.js';
import { decideSubmission } from '../modules/kyc/kyc.review.js';
import type { KycDocKind, KycDocumentShape, KycSubmissionRecord, KycSubmissionShape } from '../modules/kyc/kyc.types.js';

/**
 * Projects customer-app records into the admin console collections, and writes
 * admin decisions back onto the customer account.
 *
 * The console and the customer apps use different document shapes. They must
 * still be the same business record: `userId` / `kycId` / `orderId` on the
 * admin side are the customer's id, KYC reference, and order reference.
 */

export interface CustomerAccountProjection {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  org?: string;
  country?: string;
  tier?: number;
  kycStatus?: string;
}

const adminAccountStatus = (kycStatus?: string): string =>
  kycStatus === 'verified' ? 'verified' : kycStatus === 'rejected' ? 'rejected' : 'in_review';

export async function projectCustomerAccount(account: CustomerAccountProjection): Promise<void> {
  const kycStatus = ['none', 'pending', 'verified', 'rejected'].includes(account.kycStatus ?? '')
    ? account.kycStatus
    : 'none';
  await User.updateOne(
    { userId: account.id },
    {
      $set: {
        name: account.name || 'Customer',
        org: account.org ?? '',
        email: account.email,
        phone: account.phone,
        country: account.country ?? 'NG',
        tier: account.tier && [1, 2, 3].includes(account.tier) ? account.tier : 1,
        kycStatus,
      },
      $setOnInsert: { status: adminAccountStatus(kycStatus) },
    },
    { upsert: true },
  );
}

type WithId<T> = T & { _id: { toString(): string } };

function asSubmission(raw: WithId<KycSubmissionShape>): KycSubmissionRecord {
  const { _id, ...rest } = raw;
  return { ...(rest as KycSubmissionShape), id: _id.toString() };
}

const IMAGE_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

/** Copies a customer upload into the admin file register so reviewers can open it. */
export async function mirrorCustomerFileForReview(input: {
  fileId: string;
  userId: string;
  kycId: string;
  name: string;
  mimeType?: string;
}): Promise<{ mimeType?: string } | null> {
  const existing = await FileObject.findOne({ fileId: input.fileId }).lean();
  if (existing?.storageKey) return { mimeType: existing.mimeType };

  const customer = await FileModel.findById(input.fileId).lean();
  if (customer && customer.bytes > 0 && customer.storageKey) {
    await FileObject.updateOne(
      { fileId: input.fileId },
      {
        $set: {
          fileId: input.fileId,
          ownerId: customer.ownerId || input.userId,
          name: customer.filename || input.name,
          mimeType: customer.contentType || input.mimeType || 'application/octet-stream',
          contentType: customer.contentType || input.mimeType || 'application/octet-stream',
          sizeBytes: customer.bytes,
          fileSize: customer.fileSize || customer.bytes,
          storageKey: customer.storageKey,
          storageProvider: customer.storageProvider,
          storageBucketType: customer.storageBucketType || 'USER',
          checksum: customer.checksum,
          uploadStatus: customer.uploadStatus || 'complete',
          owner: { type: 'kyc', id: input.kycId },
          uploadedBy: input.userId,
          uploadedAt: customer.createdAt ?? new Date(),
        },
      },
      { upsert: true },
    );
    return { mimeType: customer.contentType || input.mimeType };
  }

  let root = '';
  try {
    root = loadEnv().STORAGE_LOCAL_ROOT;
  } catch {
    return null;
  }
  for (const ext of Object.keys(IMAGE_EXT)) {
    const storageKey = `kyc/${input.userId}/${input.fileId}.${ext}`;
    const full = path.resolve(root, ...storageKey.split('/'));
    if (!full.startsWith(path.resolve(root) + path.sep) || !existsSync(full)) continue;
    const mimeType = input.mimeType || IMAGE_EXT[ext];
    await FileObject.updateOne(
      { fileId: input.fileId },
      {
        $set: {
          fileId: input.fileId,
          ownerId: input.userId,
          name: `${input.name}.${ext}`,
          mimeType,
          contentType: mimeType,
          sizeBytes: statSync(full).size,
          fileSize: statSync(full).size,
          storageKey,
          storageProvider: 'local',
          storageBucketType: 'USER',
          uploadStatus: 'complete',
          owner: { type: 'kyc', id: input.kycId },
          uploadedBy: input.userId,
          uploadedAt: new Date(),
        },
      },
      { upsert: true },
    );
    return { mimeType };
  }
  return null;
}

/** Makes a customer file resolvable by the admin signed-URL route. */
export async function ensureReviewFile(fileId: string): Promise<boolean> {
  if (await FileObject.exists({ fileId })) return true;
  const [adminDoc, customerDoc, customerFile] = await Promise.all([
    KycDocument.findOne({ fileId }).lean(),
    KycDocumentModel.findOne({ fileId, discardedAt: null }).lean(),
    FileModel.findById(fileId).lean(),
  ]);
  const userId = adminDoc?.userId || customerDoc?.userId?.toString() || customerFile?.ownerId;
  if (!userId) return false;
  const mirrored = await mirrorCustomerFileForReview({
    fileId,
    userId: String(userId),
    kycId: adminDoc?.kycId || customerFile?.refId || 'kyc',
    name: adminDoc?.name || customerFile?.filename || 'Identity document',
    mimeType: customerDoc?.mimeType || customerFile?.contentType,
  });
  return Boolean(mirrored) || Boolean(await FileObject.exists({ fileId }));
}

async function activeCustomerDocs(submissionId: string): Promise<Array<WithId<KycDocumentShape>>> {
  if (!isValidObjectId(submissionId)) return [];
  return KycDocumentModel.find({ submissionId, discardedAt: null }).sort({ uploadedAt: 1 }).lean<Array<WithId<KycDocumentShape>>>();
}

async function writeAdminKycDocuments(
  submission: KycSubmissionRecord,
  existing: Array<Record<string, unknown>>,
): Promise<void> {
  const kycId = submission.reference ?? submission.publicId;
  const userId = submission.userId.toString();
  const docs = await activeCustomerDocs(submission.id);
  if (docs.length === 0) return;

  const inheritedRejected = existing.length > 0 && existing.every((d) => d.status === 'rejected');
  const inheritedReason = existing.find((d) => typeof d.rejectionReason === 'string' && d.rejectionReason)?.rejectionReason;
  const status = inheritedRejected ? 'rejected' : 'in_review';
  const projected: string[] = [];

  for (const doc of docs) {
    const kind = doc.kind as KycDocKind;
    const docId = `${kycId}:${kind}`;
    projected.push(docId);
    const name = reviewDocumentName(kind, submission.idTypeId);
    const mirrored = await mirrorCustomerFileForReview({
      fileId: doc.fileId,
      userId,
      kycId,
      name,
      mimeType: doc.mimeType,
    }).catch(() => null);
    await KycDocument.updateOne(
      { docId },
      {
        $set: {
          kycId,
          userId,
          type: kind,
          name,
          ref: submission.idNumberLast4 ? `ID ····${submission.idNumberLast4}` : doc.publicId,
          side: reviewDocumentSide(kind, submission.idTypeId),
          tier: submission.requestedTier ?? 1,
          status,
          fileId: doc.fileId,
          ...(mirrored?.mimeType || doc.mimeType ? { mimeType: mirrored?.mimeType || doc.mimeType } : {}),
          ...(status === 'rejected' && inheritedReason ? { rejectionReason: inheritedReason } : {}),
        },
        ...(status === 'in_review' ? { $unset: { rejectionReason: '' } } : {}),
      },
      { upsert: true },
    );
  }
  await KycDocument.deleteMany({ kycId, docId: { $nin: projected } });
}

/**
 * Fills in file ids for a queue row that was projected before each capture was copied.
 * Does not reopen a decision that has already been recorded.
 */
export async function backfillAdminKycFiles(kycId: string): Promise<void> {
  const existing = await KycDocument.find({ kycId }).lean();
  if (existing.some((d) => d.fileId)) return;
  const raw = await KycSubmissionModel.findOne({
    status: { $ne: 'draft' },
    $or: [{ reference: kycId }, { publicId: kycId }],
  }).lean<WithId<KycSubmissionShape>>();
  if (!raw) return;
  await writeAdminKycDocuments(asSubmission(raw), existing);
}

export async function projectKycSubmission(submission: KycSubmissionRecord, person?: string): Promise<void> {
  const kycId = submission.reference ?? submission.publicId;
  const userId = submission.userId.toString();
  const adminUser = await User.findOne({ userId }).select('name org').lean();
  await KycSubmission.updateOne(
    { kycId },
    {
      $set: {
        userId,
        person: person || submission.declaredDetails.fullName || adminUser?.name || userId,
        org: adminUser?.org ?? '',
        tier: submission.requestedTier ?? 1,
        status: 'in_review',
        submittedAt: submission.submittedAt ?? new Date(),
      },
      $setOnInsert: { history: [{ action: 'Submitted from customer app', at: new Date() }] },
    },
    { upsert: true },
  );
  await writeAdminKycDocuments(submission, []);
  const projected = await KycDocument.countDocuments({ kycId });
  if (projected === 0) {
    await KycDocument.updateOne(
      { docId: `${kycId}:identity` },
      {
        $set: {
          kycId,
          userId,
          type: 'identity',
          name: 'Identity document',
          status: 'in_review',
          tier: submission.requestedTier ?? 1,
        },
      },
      { upsert: true },
    );
  }
  await User.updateOne({ userId }, { $set: { kycStatus: 'pending', status: 'in_review', name: person || submission.declaredDetails.fullName || adminUser?.name || userId } });
}

/** Applies a console KYC decision to the customer submission when one exists. */
export async function applyAdminKycToCustomer(input: {
  kycId: string;
  staffId: string;
  decision: 'approve' | 'reject' | 'request_resubmission';
  reason?: string;
  /** Admin document ids (`KYC-…:id_front`). Empty means every capture on a resubmission. */
  documentIds?: string[];
}): Promise<void> {
  const decision =
    input.decision === 'approve'
      ? { type: 'approve' as const }
      : input.decision === 'reject'
        ? { type: 'reject' as const, rejection: { code: 'kyc/rejected', reason: input.reason ?? 'Rejected' } }
        : {
            type: 'request_resubmission' as const,
            rejection: { code: 'kyc/resubmission', reason: input.reason ?? 'Please resubmit' },
          };
  try {
    const decided = await decideSubmission({ submission: input.kycId, staffPublicId: input.staffId, decision });
    await stampCustomerDocumentReview(decided.id, input);
  } catch (err) {
    if (err instanceof AppError && err.code === 'resource/not-found') return;
    throw err;
  }
}

async function stampCustomerDocumentReview(
  submissionId: string,
  input: { decision: 'approve' | 'reject' | 'request_resubmission'; reason?: string; documentIds?: string[] },
): Promise<void> {
  if (!isValidObjectId(submissionId)) return;
  const now = new Date();
  const base = { submissionId: new Types.ObjectId(submissionId), discardedAt: null };
  if (input.decision === 'approve') {
    await KycDocumentModel.updateMany(base, { $set: { review: { status: 'verified', decidedAt: now } } });
    return;
  }
  const kinds = (input.documentIds ?? [])
    .map((id) => id.split(':')[1])
    .filter((kind): kind is KycDocKind => kind === 'id_front' || kind === 'id_back' || kind === 'selfie');
  const reason = input.reason || 'Please resubmit';
  if (!kinds.length) {
    await KycDocumentModel.updateMany(base, { $set: { review: { status: 'rejected', reason, decidedAt: now } } });
    return;
  }
  await KycDocumentModel.updateMany(
    { ...base, kind: { $in: kinds } },
    { $set: { review: { status: 'rejected', reason, decidedAt: now } } },
  );
  await KycDocumentModel.updateMany(
    { ...base, kind: { $nin: kinds } },
    { $set: { review: { status: 'verified', decidedAt: now } } },
  );
}

function quantityFromGrams(grams: number): { value: number; unit: 'g' | 'kg' | 't' } {
  if (grams >= 1_000_000) return { value: Math.round((grams / 1_000_000) * 1000) / 1000, unit: 't' };
  if (grams >= 1000) return { value: Math.round((grams / 1000) * 1000) / 1000, unit: 'kg' };
  return { value: grams, unit: 'g' };
}

const SETTLEMENT_LABEL: Record<string, string> = {
  escrow: 'Escrow',
  wire: 'Wire transfer',
  lc: 'Letter of credit',
  btc: 'Bitcoin',
};

const FORM_LABEL: Record<string, string> = {
  raw: 'Raw',
  semi_finished: 'Semi-finished',
  finished: 'Finished',
};

const LISTING_STATUS_FOR_STAGE: Record<string, ListingStatus> = {
  verification: 'submitted',
  pricing_confirmation: 'submitted',
  agent_visit: 'visit_scheduled',
  inspection_approval: 'verified',
  payment_released: 'in_transit',
  custody_transfer: 'received',
};

/** Listing statuses only move forward. Payment is recorded on the order; custody is `received`. */
const LISTING_RANK: Record<string, number> = {
  draft: 0,
  submitted: 1,
  visit_scheduled: 2,
  verified: 3,
  in_transit: 4,
  received: 5,
  paid: 6,
};

const VERIFICATION_LABEL: Record<ListingStatus, string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  visit_scheduled: 'Visit scheduled',
  verified: 'Verified',
  in_transit: 'In transit',
  received: 'Received',
  paid: 'Paid',
  rejected: 'Rejected',
};

function adminOrderStatus(status: string): 'active' | 'completed' | 'cancelled' {
  if (status === 'cancelled' || status === 'rejected') return 'cancelled';
  // `paid` is not custody. Completing the desk order here blocked the custody-transfer write.
  if (status === 'completed' || status === 'received') return 'completed';
  return 'active';
}

function listingLocation(address: IListing['verificationAddress']): string {
  const country = address.countryName || address.country;
  return [address.streetAddress, address.city, address.region, country].filter(Boolean).join(', ');
}

function stageForListing(status: ListingStatus): OrderStage {
  if (status === 'visit_scheduled') return 'agent_visit';
  if (status === 'verified' || status === 'in_transit') return 'inspection_approval';
  if (status === 'paid') return 'payment_released';
  if (status === 'received') return 'custody_transfer';
  return 'verification';
}

async function projectAccountForUser(userId: string): Promise<void> {
  const user = await UserModel.findById(userId).lean();
  if (!user) return;
  await projectCustomerAccount({
    id: userId,
    name: user.profile?.fullName || user.profile?.displayName || 'Customer',
    email: user.email,
    phone: user.phone,
    org: user.profile?.companyName,
    country: user.profile?.countryCode,
    tier: user.tier,
    kycStatus: user.kycStatus,
  });
}

/** Copies a desk-confirmed total onto the customer order and sell listing that share this reference. */
export async function writeConfirmedCustomerPrice(
  reference: string,
  value: { amountMinor: number; currency: string },
  unitPrice: { amount: number; per: string },
  session?: ClientSession,
): Promise<void> {
  const money = { amountMinor: value.amountMinor, currency: value.currency || 'USD' };
  const zero = { amountMinor: 0, currency: money.currency };
  const lookup = OrderModel.findOne({ reference }).select('lines');
  if (session) lookup.session(session);
  const customer = await lookup.lean();
  const set: Record<string, unknown> = {
    priceConfirmed: true,
    total: money,
    subtotal: money,
    platformFee: zero,
    surcharge: zero,
  };
  if (customer && (customer.lines ?? []).length === 1) {
    const e4 = quotedPriceToE4PerGram(unitPrice.amount, unitPrice.per);
    if (e4 > 0) {
      set['lines.0.unitPriceMinorE4PerGram'] = e4;
      set['lines.0.lineTotalMinor'] = money.amountMinor;
    }
  }
  await OrderModel.updateOne({ reference }, { $set: set }, { session });
  await ListingModel.updateOne(
    { reference },
    { $set: { priceConfirmed: true, indicativeNet: money }, $unset: { quoteSnapshot: '' } },
    { session },
  );
}

function confirmedCustomerPrice(order: IOrder): Record<string, unknown> | null {
  if (!order.priceConfirmed || typeof order.total?.amountMinor !== 'number') return null;
  const currency = order.total.currency || 'USD';
  const fields: Record<string, unknown> = {
    value: { amountMinor: order.total.amountMinor, currency, scale: 2 },
    priceConfirmedAt: order.updatedAt ?? new Date(),
  };
  const line = order.lines[0];
  const rateMinor = line?.unitPriceMinorE4PerGram ? unitPriceMinorPerGram(line.unitPriceMinorE4PerGram) : 0;
  if (rateMinor > 0) fields.lockedRate = { amountMinor: rateMinor, currency, scale: 2, per: 'g' };
  return fields;
}

export async function projectCustomerOrder(order: IOrder): Promise<void> {
  const line = order.lines[0];
  const qty = quantityFromGrams(order.totalGrams);
  const stage = ORDER_STAGES[order.stageIndex] ?? 'verification';
  const settlement = SETTLEMENT_LABEL[order.settlement?.method || order.paymentMethod] ?? order.paymentMethod;
  const commercial: Record<string, unknown> = {
    side: order.side,
    mineral: { ...(line?.productId ? { id: line.productId } : {}), name: line?.name ?? 'Mineral' },
    counterpartyId: order.userId,
    quantity: qty,
    openedAt: order.createdAt ?? new Date(),
    origin: [order.delivery?.city, order.delivery?.region, order.region].filter(Boolean).join(', '),
    destination: order.delivery?.facilityName || order.delivery?.streetAddress || '',
    settlementMethod: settlement,
    customerStatus: order.status,
    note: `Customer order ${order._id}`,
  };
  const agreed = confirmedCustomerPrice(order);
  const existing = await Order.findOne({ orderId: order.reference }).select('priceConfirmedAt paymentStatus').lean();
  const locked = Boolean(existing?.priceConfirmedAt) || existing?.paymentStatus === 'released';
  if (existing) {
    await Order.updateOne({ orderId: order.reference }, { $set: { ...commercial, status: adminOrderStatus(order.status) } });
    if (!locked && agreed) {
      await Order.updateOne({ orderId: order.reference, priceConfirmedAt: null, paymentStatus: { $ne: 'released' } }, { $set: agreed });
    } else if (!locked) {
      await Order.updateOne(
        { orderId: order.reference, priceConfirmedAt: null, paymentStatus: { $ne: 'released' } },
        { $unset: { value: 1, lockedRate: 1 } },
      );
    }
    return;
  }
  await Order.updateOne(
    { orderId: order.reference },
    {
      $set: { ...commercial, ...(agreed ?? {}) },
      $setOnInsert: {
        status: adminOrderStatus(order.status),
        stage,
        stageEnteredAt: new Date(),
        stageLog: [{ stage, at: new Date(), description: 'Received from the customer app' }],
        paymentStatus: order.settlement?.status === 'released' ? 'released' : 'due_on_approval',
      },
    },
    { upsert: true },
  );
}

async function listingPhotoDocuments(listing: IListing) {
  const documents = [];
  for (const [index, photo] of listing.photos.entries()) {
    try {
      await mirrorCustomerFileForReview({
        fileId: photo.fileId,
        userId: listing.userId,
        kycId: listing.reference,
        name: `Listing photo ${index + 1}`,
      });
    } catch (err) {
      logger.error({ err, fileId: photo.fileId }, 'listing photo was not mirrored for review');
    }
    documents.push({
      id: photo._id,
      name: `Photo ${index + 1}`,
      ref: photo.fileId,
      status: 'in_review',
      fileId: photo.fileId,
    });
  }
  return documents;
}

/** Listing photos are `{ fileId }` rows. Older rows may be a bare id. Never drop an id that is already stored. */
export function listingPhotoFileIds(listing: { photos?: Array<{ fileId?: string } | string> | null }): string[] {
  const raw = (listing.photos ?? []) as Array<{ fileId?: string } | string>;
  const ids = raw
    .map((photo) => (typeof photo === 'string' ? photo : photo?.fileId || ''))
    .map((id) => id.trim())
    .filter(Boolean);
  return [...new Set(ids)];
}

/** Copies listing image file ids onto the customer sell order without replacing ids that are already there. */
async function keepListingPhotos(listing: IListing): Promise<void> {
  const incoming = listingPhotoFileIds(listing);
  const order = await OrderModel.findOne({ reference: listing.reference }).select('sell').lean();
  if (!order) return;
  const current = (order.sell?.photoFileIds ?? []).filter(Boolean);
  const merged = [...new Set([...current, ...incoming])];
  const set: Record<string, unknown> = {};
  if (!order.sell?.name) {
    const qty = quantityFromGrams(listing.grams);
    set['sell.mineralSlug'] = listing.categoryKey || listing.mineralName;
    set['sell.name'] = listing.mineralName;
    set['sell.form'] = FORM_LABEL[listing.form] ?? listing.form;
    set['sell.qty'] = { measure: 'mass', unit: qty.unit, value: qty.value, base: listing.grams, grams: listing.grams };
  }
  if (merged.length !== current.length) {
    set['sell.photoFileIds'] = merged;
    set['sell.photosReceived'] = merged.length;
  }
  if (Object.keys(set).length === 0) return;
  await OrderModel.updateOne({ reference: listing.reference }, { $set: set });
}

/** A submitted sell listing is also a customer order, so My Orders follows the same stage index as the desk. */
async function ensureSellCustomerOrder(listing: IListing): Promise<void> {
  const existing = await OrderModel.findOne({ reference: listing.reference }).select('_id').lean();
  if (existing) {
    await keepListingPhotos(listing);
    return;
  }
  const admin = await Order.findOne({ orderId: listing.reference }).select('stage stageLog priceConfirmedAt value').lean();
  const stageName = (admin?.stage as OrderStage | undefined) ?? stageForListing(listing.status);
  const idx = Math.max(0, ORDER_STAGES.indexOf(stageName));
  const history: Array<{ index: number; key: string; at: Date; note?: string }> = [];
  for (const entry of (admin?.stageLog ?? []) as Array<{ stage?: string; at?: Date; description?: string }>) {
    const index = ORDER_STAGES.indexOf(entry.stage as OrderStage);
    if (index < 0) continue;
    history.push({
      index,
      key: stagesFor('sell')[index]?.key ?? entry.stage ?? 'submitted',
      at: entry.at ?? new Date(),
      note: entry.description,
    });
  }
  if (!history.some((entry) => entry.index === idx)) {
    history.push({ index: idx, key: stagesFor('sell')[idx]!.key, at: listing.submittedAt ?? new Date(), note: 'Sell listing submitted' });
  }
  const currency = admin?.value?.currency || listing.indicativeNet?.currency || 'USD';
  const confirmed = Boolean(admin?.priceConfirmedAt) && typeof admin?.value?.amountMinor === 'number' && admin.value.amountMinor > 0;
  const money = confirmed
    ? { amountMinor: admin!.value.amountMinor as number, currency }
    : { amountMinor: 0, currency };
  const zero = { amountMinor: 0, currency };
  const photoFileIds = listingPhotoFileIds(listing);
  const qty = quantityFromGrams(listing.grams);
  try {
  await OrderModel.create({
    reference: listing.reference,
    userId: listing.userId,
    side: 'sell',
    status: CUSTOMER_STATUS_FOR_STAGE[idx] ?? 'pending_review',
    stageIndex: idx,
    stageHistory: history,
    source: { kind: 'listing', refId: listing._id },
    lines: [{ name: listing.mineralName, grams: listing.grams, unitPriceMinorE4PerGram: 0, lineTotalMinor: money.amountMinor }],
    totalGrams: listing.grams,
    subtotal: money,
    platformFee: zero,
    surcharge: zero,
    total: money,
    priceConfirmed: confirmed,
    paymentMethod: 'wire',
    paymentTaken: idx >= 4,
    settlement: {
      method: 'wire',
      status: idx >= 4 ? 'released' : 'not_funded',
      ...(idx >= 4 ? { releasedAt: new Date() } : {}),
    },
    region: listing.verificationAddress?.region || listing.verificationAddress?.city,
    delivery: {
      city: listing.verificationAddress?.city,
      region: listing.verificationAddress?.region,
      country: listing.verificationAddress?.country,
      streetAddress: listing.verificationAddress?.streetAddress,
    },
    documents: docsFor('sell').map((doc) => ({ _id: opaqueId('doc'), ...doc })),
    sell: {
      mineralSlug: listing.categoryKey || listing.mineralName,
      name: listing.mineralName,
      form: FORM_LABEL[listing.form] ?? listing.form,
      qty: { measure: 'mass', unit: qty.unit, value: qty.value, base: listing.grams, grams: listing.grams },
      photoFileIds,
      photosReceived: photoFileIds.length,
    },
    settlementKey: `listing:${listing._id}`,
    version: 0,
  });
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000) {
      await keepListingPhotos(listing);
      return;
    }
    throw err;
  }
}

/** A submitted customer sell listing becomes a sell-side order the desk can verify. */
export async function projectCustomerListing(listing: IListing): Promise<void> {
  if (listing.status === 'draft') return;
  try {
    await projectAccountForUser(listing.userId);
  } catch (err) {
    logger.error({ err, userId: listing.userId }, 'seller account was not projected');
  }
  const qty = quantityFromGrams(listing.grams);
  const documents = await listingPhotoDocuments(listing);
  const stage = stageForListing(listing.status);
  const commercial: Record<string, unknown> = {
    side: 'sell',
    mineral: { ...(listing.mineralId ? { id: listing.mineralId } : {}), name: listing.mineralName },
    counterpartyId: listing.userId,
    quantity: qty,
    openedAt: listing.submittedAt ?? listing.createdAt ?? new Date(),
    origin: listingLocation(listing.verificationAddress),
    settlementMethod: listing.payoutPreference || 'Seller payout',
    mineralForm: FORM_LABEL[listing.form] ?? listing.form,
    customerStatus: listing.status,
    verificationStatus: VERIFICATION_LABEL[listing.status] ?? listing.status,
    listingId: listing._id,
    note: `Customer sell listing ${listing.reference}`,
  };
  const existing = await Order.findOne({ orderId: listing.reference }).select('documents priceConfirmedAt paymentStatus').lean();
  if (existing) {
    const have = new Set((existing.documents ?? []).map((doc: { fileId?: string }) => doc.fileId).filter(Boolean));
    const missingPhotos = documents.filter((doc) => doc.fileId && !have.has(doc.fileId));
    const set: Record<string, unknown> = {
      ...commercial,
      status: adminOrderStatus(listing.status),
    };
    if ((existing.documents ?? []).length === 0 && documents.length) set.documents = documents;
    await Order.updateOne({ orderId: listing.reference }, { $set: set });
    if ((existing.documents ?? []).length > 0 && missingPhotos.length) {
      await Order.updateOne({ orderId: listing.reference }, { $push: { documents: { $each: missingPhotos } } });
    }
    const locked = Boolean(existing.priceConfirmedAt) || existing.paymentStatus === 'released';
    if (!locked) {
      await Order.updateOne(
        { orderId: listing.reference, priceConfirmedAt: null, paymentStatus: { $ne: 'released' } },
        { $unset: { value: 1, lockedRate: 1 } },
      );
    }
    await ensureSellCustomerOrder(listing);
    return;
  }
  await Order.updateOne(
    { orderId: listing.reference },
    {
      $set: commercial,
      $setOnInsert: {
        status: adminOrderStatus(listing.status),
        stage,
        stageEnteredAt: new Date(),
        stageLog: [{ stage, at: listing.submittedAt ?? new Date(), description: 'Sell listing submitted from the customer app' }],
        paymentStatus: 'due_on_approval',
        documents,
      },
    },
    { upsert: true },
  );
  await ensureSellCustomerOrder(listing);
}

let tradeSync: Promise<void> | null = null;
let tradeSyncedAt = 0;

/** Copies customer buy orders and submitted sell listings that the desk does not have yet. */
export function syncCustomerTradeToAdmin(): Promise<void> {
  if (Date.now() - tradeSyncedAt < 15_000) return Promise.resolve();
  if (!tradeSync) {
    tradeSync = (async () => {
      try {
        const orders = await OrderModel.find().sort({ createdAt: -1 }).limit(200).lean<IOrder[]>();
        for (const order of orders) {
          await safeProject(`order ${order.reference}`, async () => {
            await projectAccountForUser(order.userId);
            await projectCustomerOrder(order);
          });
        }
        const listings = await ListingModel.find({ status: { $ne: 'draft' } }).sort({ createdAt: -1 }).limit(200).lean<IListing[]>();
        for (const listing of listings) {
          await safeProject(`listing ${listing.reference}`, () => projectCustomerListing(listing));
        }
        tradeSyncedAt = Date.now();
      } catch (err) {
        logger.error({ err }, 'customer trade sync failed');
      }
    })().finally(() => {
      tradeSync = null;
    });
  }
  return tradeSync;
}

const CUSTOMER_STATUS_FOR_STAGE: Record<number, IOrder['status']> = {
  0: 'pending_review',
  1: 'active',
  2: 'active',
  3: 'active',
  4: 'active',
  5: 'completed',
};

/** Desk stage change on `adm_orders` is written back onto the customer order with the same reference. */
export async function reflectAdminOrderStage(orderReference: string, stage: string): Promise<void> {
  const idx = ORDER_STAGES.indexOf(stage as OrderStage);
  if (idx < 0) return;
  const listing = await ListingModel.findOne({ reference: orderReference }).lean<IListing>();
  if (listing) await ensureSellCustomerOrder(listing);
  const customer = await OrderModel.findOne({ reference: orderReference }).select('side').lean<IOrder>();
  const status = CUSTOMER_STATUS_FOR_STAGE[idx] ?? 'active';
  const key = customer ? (stagesFor(customer.side)[idx]?.key ?? stage) : stage;
  const customerSet: Record<string, unknown> = { stageIndex: idx, status };
  if (idx >= 4) {
    customerSet.paymentTaken = true;
    customerSet['settlement.status'] = 'released';
    customerSet['settlement.releasedAt'] = new Date();
  }
  await OrderModel.updateOne(
    { reference: orderReference },
    {
      $set: customerSet,
      $push: { stageHistory: { index: idx, key, at: new Date(), note: 'Updated from the operations console' } },
    },
  );
  await Order.updateOne({ orderId: orderReference }, { $set: { customerStatus: status } });
  if (!listing) return;
  const next = LISTING_STATUS_FOR_STAGE[stage];
  if (!next || listing.status === 'rejected') return;
  const currentRank = LISTING_RANK[listing.status] ?? 0;
  const nextRank = LISTING_RANK[next] ?? 0;
  if (nextRank <= currentRank) return;
  await ListingModel.updateOne({ reference: orderReference }, { $set: { status: next } });
  await Order.updateOne(
    { orderId: orderReference },
    { $set: { customerStatus: next, verificationStatus: VERIFICATION_LABEL[next] } },
  );
}

export async function safeProject(label: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    logger.error({ err, label }, 'customer/admin projection failed');
  }
}

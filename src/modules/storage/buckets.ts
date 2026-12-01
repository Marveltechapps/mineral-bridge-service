/** Server-side choice of bucket and object key. Request bodies never select a bucket. */

export type StorageBucketType = 'USER' | 'ADMIN';

export type StorageArea =
  | 'kyc'
  | 'profile'
  | 'sell'
  | 'listing'
  | 'customer-document'
  | 'catalogue-category'
  | 'catalogue-subcategory'
  | 'catalogue-mineral'
  | 'catalogue-product'
  | 'banner'
  | 'document'
  | 'inspection'
  | 'report';

const ADMIN_AREAS = new Set<StorageArea>([
  'catalogue-category',
  'catalogue-subcategory',
  'catalogue-mineral',
  'catalogue-product',
  'banner',
  'document',
  'inspection',
  'report',
]);

export function safeStorageName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(-120) || 'file';
}

export function assertStorageKey(key: string): void {
  if (!key || key.startsWith('/') || key.includes('\\') || key.split('/').some((part) => part === '..' || part === '')) {
    throw new Error('Invalid storage key');
  }
}

export function inferArea(bucket: StorageBucketType, purpose: string): StorageArea {
  if (bucket === 'ADMIN') {
    if (purpose === 'listing-photo' || purpose === 'sell_photo' || purpose === 'sell-photo' || purpose === 'avatar') {
      return 'catalogue-product';
    }
    if (purpose === 'inspection' || purpose === 'inspection_report') return 'inspection';
    if (purpose === 'banner') return 'banner';
    return 'document';
  }
  if (purpose === 'kyc') return 'kyc';
  if (purpose === 'avatar') return 'profile';
  if (purpose === 'listing-photo') return 'listing';
  if (purpose === 'sell_photo' || purpose === 'sell-photo' || purpose === 'delivery_photo') return 'sell';
  return 'customer-document';
}

/** Customer uploads never land on an admin prefix, and admin uploads never land on a customer prefix. */
export function buildStorageKey(input: {
  bucket: StorageBucketType;
  ownerId: string;
  fileId: string;
  filename: string;
  purpose: string;
  refId?: string;
  area?: StorageArea;
}): string {
  const requested = input.area;
  const area =
    requested && (input.bucket === 'ADMIN') === ADMIN_AREAS.has(requested)
      ? requested
      : inferArea(input.bucket, input.purpose);
  const name = safeStorageName(input.filename);
  const owner = safeStorageName(input.ownerId).slice(0, 80);
  const id = safeStorageName(input.fileId);
  const ref = safeStorageName(input.refId || 'draft').slice(0, 80);
  if (input.bucket === 'USER') {
    if (area === 'kyc') return `customers/${owner}/kyc/${id}/${name}`;
    if (area === 'profile') return `customers/${owner}/profile/${id}/${name}`;
    if (area === 'sell') return `customers/${owner}/sell/${ref}/${id}/${name}`;
    if (area === 'listing') return `customers/${owner}/listings/${ref}/${id}/${name}`;
    return `customers/${owner}/documents/${id}/${name}`;
  }
  if (area === 'catalogue-category') return `catalogue/categories/${id}/${name}`;
  if (area === 'catalogue-subcategory') return `catalogue/subcategories/${id}/${name}`;
  if (area === 'catalogue-mineral') return `catalogue/minerals/${id}/${name}`;
  if (area === 'catalogue-product') return `catalogue/products/${id}/${name}`;
  if (area === 'banner') return `banners/${id}/${name}`;
  if (area === 'inspection') return `inspections/${id}/${name}`;
  if (area === 'report') return `reports/${id}/${name}`;
  return `documents/${id}/${name}`;
}

export function isKycStorageKey(key: string | undefined | null): boolean {
  if (!key) return false;
  return key.startsWith('kyc/') || key.includes('/kyc/');
}

export interface BucketHint {
  storageBucketType?: string | null;
  storageKey?: string | null;
  purpose?: string | null;
  refType?: string | null;
  uploadedBy?: { kind?: string } | null;
  owner?: { type?: string } | null;
}

/** Where an existing object lives. Explicit metadata wins. Staff and catalogue records are admin. */
export function bucketForRecord(file: BucketHint): StorageBucketType {
  if (file.storageBucketType === 'USER' || file.storageBucketType === 'ADMIN') return file.storageBucketType;
  if (file.uploadedBy?.kind === 'staff') return 'ADMIN';
  if (file.refType === 'product' || file.refType === 'banner' || file.refType === 'inspection') return 'ADMIN';
  if (file.owner?.type === 'banner' || file.owner?.type === 'course') return 'ADMIN';
  const key = file.storageKey ?? '';
  if (/^(catalogue|banners|documents|inspections|reports|exports)\//.test(key)) return 'ADMIN';
  return 'USER';
}

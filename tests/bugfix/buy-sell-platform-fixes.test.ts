/**
 * Buy and sell platform fixes: seller documents, masked bank details, invoices,
 * inspection reports, shipment mapping, closed-shipment edits, and lot creation.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CategoryModel, MineralTypeModel, ProductModel, SubcategoryModel } from '../../src/models/catalog.model.js';
import { ShipmentModel } from '../../src/models/contract-lc.model.js';
import { OrderModel } from '../../src/models/order.model.js';
import { FileModel } from '../../src/models/file.model.js';
import { InspectionModel, IssuedDocumentModel } from '../../src/models/workflow.model.js';
import { buildAdminConsole, createConsoleLot, issueConsoleInvoice } from '../../src/modules/admin/v2/admin-console.service.js';
import { downloadDocument, updateShipment } from '../../src/modules/admin/v2/admin-desk.service.js';
import { validateSellerPayout } from '../../src/modules/orders/seller-payout.js';
import { v2DocumentsService } from '../../src/modules/documents/v2.documents.service.js';
import { clearDb, createUser, startDb, stopDb } from '../helpers/harness.js';

const staff = { id: 'staff-1', name: 'Adaeze Okafor', publicId: 'staff-1' };
const money = { amountMinor: 250000, currency: 'USD', scale: 2, display: 'USD 2,500.00' };

beforeAll(async () => {
  await startDb();
}, 120_000);

afterAll(async () => {
  await stopDb();
});

beforeEach(async () => {
  await clearDb();
});

async function sellOrder(over: Record<string, unknown> = {}) {
  const userId = await createUser({ roles: ['seller'], profile: { fullName: 'Kemi Ade' } });
  const order = await OrderModel.create({
    reference: 'MB-SELL-26-9001',
    userId,
    customerNo: 'C-9001',
    side: 'sell',
    status: 'active',
    source: { kind: 'sell_request' },
    workflow: { definition: 'sell.v2', stepKey: 'inspect', stepIndex: 4, owner: 'platform', role: 'ops', enteredAt: new Date() },
    lines: [],
    sell: {
      mineralSlug: 'gold',
      name: 'Gold dore',
      qty: { measure: 'mass', unit: 'kg', value: 2, base: 2000 },
      grade: 'Au 88%',
      form: 'Dore',
      photoFileIds: [],
      documentFileIds: [],
      ...(over.sell as object | undefined),
    },
    sellerForm: over.sellerForm,
    totalGrams: 2000,
    subtotal: money,
    platformFee: money,
    surcharge: { amountMinor: 0, currency: 'USD', scale: 2 },
    total: money,
    pricing: { quotedTotal: money, lockedTotal: money },
    version: 3,
  });
  return order;
}

describe('seller documents, bank details, invoice and inspection', () => {
  it('shows uploaded document images by name and masks the saved bank account', async () => {
    await FileModel.create({
      _id: 'fil_doc_1',
      ownerId: 'user',
      purpose: 'sell_document',
      filename: 'assay-photo.jpg',
      contentType: 'image/jpeg',
      bytes: 1200,
      storageKey: 'missing/assay-photo.jpg',
    });
    const order = await sellOrder({
      sell: { documentFileIds: ['fil_doc_1'] },
      sellerForm: {
        payout: { method: 'bank_transfer', label: 'NEFT', holder: 'Kemi Ade', bankName: 'HDFC Bank', account: '123456789012', accountMasked: '••••9012', ifsc: 'HDFC0001234' },
        inspectionSlot: { date: '2026-12-02', time: '10:00', address: 'Lagos yard' },
      },
    });
    const page = await buildAdminConsole({ page: 1, pageSize: 20 });
    const row = page.orders.find((item) => item.id === order.reference) as {
      sell?: { docs: string[]; files: { kind: string; name: string; fileId: string }[] };
      form?: { payout: { holder: string; bank: string; account: string; ifsc: string; method: string } };
    };
    expect(row.sell?.docs).toEqual(['assay-photo.jpg']);
    expect(row.sell?.files[0]).toMatchObject({ kind: 'doc', name: 'assay-photo.jpg', fileId: 'fil_doc_1' });
    expect(row.form?.payout).toMatchObject({ holder: 'Kemi Ade', bank: 'HDFC Bank', account: '••••9012', ifsc: 'HDFC0001234', method: 'NEFT' });
    expect(JSON.stringify(row.form)).not.toContain('123456789012');
  });

  it('links the issued invoice and inspection report to the sell request', async () => {
    const order = await sellOrder();
    const invoice = await issueConsoleInvoice(order.reference, 7.5, staff);
    await InspectionModel.create({
      orderId: String(order._id),
      type: 'third_party',
      status: 'report_uploaded',
      schedule: { date: '2026-12-02', time: '10:00', location: 'Lagos yard', scheduledBy: { kind: 'staff', id: staff.id, name: staff.name }, at: new Date() },
      report: { certificateNo: 'SGS-9001', grade: 'Au 90%', net: { value: 1.8, unit: 'kg' }, result: 'compliant', remarks: 'Seals intact' },
    });
    const report = await v2DocumentsService.issueFromOrder({
      orderId: String(order._id),
      type: 'inspection_report',
      actor: { kind: 'staff', id: staff.id, name: staff.name },
      data: { certificateNo: 'SGS-9001' },
    });
    const page = await buildAdminConsole({ page: 1, pageSize: 20 });
    const row = page.orders.find((item) => item.id === order.reference) as {
      invoice?: { no: string; docNo: string; rate: number };
      sgs?: { no: string; docNo: string; liveDoc: boolean; grade: string; result: string };
    };
    expect(row.invoice).toMatchObject({ no: invoice.number, docNo: invoice.number, rate: 7.5 });
    expect(row.sgs).toMatchObject({ no: 'SGS-9001', docNo: report.number, liveDoc: true, grade: 'Au 90%', result: 'compliant' });
    const downloaded = await downloadDocument(invoice.number);
    const pdf = Buffer.from(downloaded.contentBase64, 'base64').toString('latin1');
    expect(pdf.startsWith('%PDF')).toBe(true);
    expect(pdf).toContain(order.reference);
    expect(pdf).toContain('Kemi Ade');
    const rendered = await v2DocumentsService.getByNumber({ number: report.number, staff: true, format: 'json' });
    expect(rendered.kind).toBe('json');
    if (rendered.kind === 'json') {
      const text = JSON.stringify(rendered.document);
      expect(text).toContain('SGS-9001');
      expect(text).toContain('Gold dore');
      expect(text).toContain('compliant');
      expect(text).not.toContain('Demo file');
    }
  });

  it('rejects empty and invalid bank details and keeps a valid payout', () => {
    expect(() => validateSellerPayout({ method: 'bank_transfer' })).toThrow(/bank account/i);
    const saved = validateSellerPayout({
      method: 'bank_transfer', label: 'RTGS', holder: 'Kemi Ade', bankName: 'Zenith', account: '0099887766', ifsc: 'ZEIBNGLA',
    });
    expect(saved.accountMasked).toBe('••••7766');
    expect(saved.ifsc).toBe('ZEIBNGLA');
    expect(() => validateSellerPayout({ method: 'upi', holder: 'Kemi', upiId: 'nope' })).toThrow(/payout/i);
  });
});

describe('shipment details and lot creation', () => {
  it('maps the sell route separately from the current location and blocks edits after completion', async () => {
    const order = await sellOrder();
    await ShipmentModel.create({
      reference: 'MB-SH-9001',
      ownerIds: [order.userId],
      orderId: String(order._id),
      direction: 'seller_to_vault',
      partnerId: '',
      mode: ['road'],
      status: 'in_transit',
      currentLocation: 'Seller yard, Lagos',
      pickup: { address: 'Seller yard, Lagos' },
      route: { toPort: 'Apapa vault' },
      contact: 'Tunde',
      progressPercent: 10,
      events: [{ _id: 'sev1', index: 0, title: 'Partner assigned', occurredAt: new Date(), projected: false }],
      documents: [],
    });
    const page = await buildAdminConsole({ page: 1, pageSize: 20 });
    const row = page.orders.find((item) => item.id === order.reference) as {
      ship?: { id: string; from: string; to: string; location: string; status: string; mode: string; orderId: string };
    };
    expect(row.ship).toMatchObject({
      id: 'MB-SH-9001',
      orderId: order.reference,
      from: 'Seller yard, Lagos',
      to: 'Apapa vault',
      location: 'Seller yard, Lagos',
      status: 'In transit',
      mode: 'Road',
    });
    await OrderModel.updateOne({ _id: order._id }, { $set: { status: 'completed', 'workflow.stepKey': 'done' } });
    await expect(updateShipment('MB-SH-9001', { location: 'Somewhere else' }, staff)).rejects.toMatchObject({ code: 'shipment/closed' });
    const stored = await ShipmentModel.findOne({ reference: 'MB-SH-9001' }).lean();
    expect(stored?.currentLocation).toBe('Seller yard, Lagos');
  });

  it('creates a lot from a subcategory slug and keeps it on the catalogue', async () => {
    await CategoryModel.create({ slug: 'precious', name: 'Precious', active: true });
    await SubcategoryModel.create({ slug: 'gold-bars', name: 'Gold bars', categorySlug: 'precious', active: true });
    await MineralTypeModel.create({ slug: 'precious-gold', name: 'Gold', categorySlug: 'precious', subcategorySlug: 'gold-bars', mineralCode: 'AU', active: true });
    const created = await createConsoleLot({ name: 'Accra dore', mineral: 'gold-bars', unit: 'kg', avail: 3, origin: 'Ghana', minOrder: 1 });
    const lot = await ProductModel.findOne({ reference: created.reference }).lean();
    expect(lot?.typeSlug).toBe('precious-gold');
    expect(lot?.categorySlug).toBe('precious');
    expect(lot?.subcategorySlug).toBe('gold-bars');
    expect(lot?.seller?.name).toBe('Mineral Bridge');
    expect(lot?.availableGrams).toBe(3000);
    expect(lot?.attributes).toMatchObject({ availableQty: 3, unit: 'kg', minQty: 1 });
    const page = await buildAdminConsole({ page: 1, pageSize: 20 });
    expect(page.lots.some((item) => item.id === created.reference && item.name === 'Accra dore')).toBe(true);
    expect(await IssuedDocumentModel.countDocuments({ 'entity.id': String(lot?._id) })).toBe(0);
  });
});

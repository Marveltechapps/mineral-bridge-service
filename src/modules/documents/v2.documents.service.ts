import { now } from '../../common/utils/clock.js';
import { forbidden, notFound } from '../../common/errors/app-error.js';
import { references } from '../../common/utils/references.js';
import { OrderModel, type IOrder } from '../../models/order.model.js';
import {
  InspectionModel,
  IssuedDocumentModel,
  QuotationModel,
  type IIssuedDocument,
  type IssuedDocumentType,
} from '../../models/workflow.model.js';
import type { ActorRef } from '../../models/schema-primitives.js';
import { UserModel } from '../users/user.model.js';
import { maskAccount } from '../orders/seller-payout.js';

const TYPE_PREFIX: Partial<Record<IssuedDocumentType, string>> = {
  quotation: 'QT',
  e_contract: 'CT',
  sell_e_contract: 'SCT',
  auction_terms: 'AT',
  auction_result: 'AR',
  payment_receipt: 'PR',
  tax_invoice: 'TI',
  inspection_report: 'IR',
  test_certificate: 'TC',
  payment_advice: 'PA',
  consignment_note: 'CN',
  proof_of_delivery: 'POD',
  completion_certificate: 'CC',
  refund_receipt: 'RR',
  cancellation_confirmation: 'CX',
};

function summary(doc: IIssuedDocument) {
  return {
    number: doc.number,
    type: doc.type,
    version: doc.version,
    status: doc.status,
    issuedAt: doc.issuedAt.toISOString(),
    entity: doc.entity,
  };
}

function moneyText(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    const row = value as { display?: string; amountMinor?: number; currency?: string; scale?: number };
    if (row.display) return row.display;
    if (typeof row.amountMinor === 'number') {
      const scale = row.scale ?? 2;
      return `${row.currency || 'USD'} ${(row.amountMinor / 10 ** scale).toFixed(Math.min(scale, 2))}`;
    }
  }
  return '';
}

function qtyText(qty: unknown): string {
  if (!qty || typeof qty !== 'object') return '';
  const row = qty as { value?: number; unit?: string; base?: number };
  if (row.value != null && row.unit) return `${row.value} ${row.unit}`;
  if (row.base != null && row.unit) return `${row.base} ${row.unit}`;
  return '';
}

function kept(label: string, value: unknown): { label: string; value: unknown } | null {
  if (value == null || value === '') return null;
  return { label, value };
}

function pack(rows: Array<{ label: string; value: unknown } | null>): { label: string; value: unknown }[] {
  return rows.filter((row): row is { label: string; value: unknown } => row != null);
}

type DocFacts = Record<string, unknown>;

async function loadFacts(doc: IIssuedDocument, order: IOrder | null): Promise<DocFacts> {
  const stored = (doc.data ?? {}) as Record<string, unknown>;
  if (!order) return stored;
  const user = await UserModel.findById(order.userId).select('profile email business').lean();
  const profile = (user as { profile?: { fullName?: string; companyName?: string } } | null)?.profile;
  const business = (user as { business?: { name?: string } } | null)?.business;
  const customer = profile?.fullName || business?.name || profile?.companyName || order.customerNo || '';
  const sell = order.side === 'sell';
  const payout = ((order.sellerForm as { payout?: Record<string, unknown> } | undefined)?.payout) ?? {};
  const facts: DocFacts = {
    ...stored,
    orderRef: order.reference,
    sellerName: sell ? customer : 'Mineral Bridge',
    buyerName: sell ? 'Mineral Bridge' : customer,
    product: stored.product || order.sell?.name || order.lines?.[0]?.name || '',
    holder: stored.holder || payout.holder || '',
    bankName: stored.bankName || payout.bankName || '',
    account: stored.account || payout.accountMasked || maskAccount(payout.account || payout.accountNumber),
    ifsc: stored.ifsc || payout.ifsc || '',
    method: stored.method || payout.label || payout.method || '',
  };
  if (doc.type === 'tax_invoice' || doc.type === 'payment_receipt') {
    const quote = await QuotationModel.findOne({ orderId: order._id }).sort({ rev: -1 }).lean();
    const lines = Array.isArray(stored.lines) ? stored.lines : (quote?.lines ?? []).map((line) => ({
      name: line.name,
      qty: qtyText(line.qty),
      price: moneyText(line.price),
    }));
    facts.lines = lines;
    facts.subtotal = moneyText(stored.subtotal || quote?.product || order.subtotal);
    facts.total = moneyText(stored.total || quote?.total || order.pricing?.lockedTotal || order.total);
    facts.rate = stored.rate ?? '';
    const rate = Number(facts.rate);
    const totalMinor = (quote?.total ?? order.pricing?.lockedTotal ?? order.total)?.amountMinor;
    if (Number.isFinite(rate) && typeof totalMinor === 'number') {
      facts.tax = moneyText({ amountMinor: Math.round(totalMinor * rate / 100), currency: order.total?.currency || 'USD', scale: 2 });
    }
  }
  if (doc.type === 'inspection_report' || doc.type === 'test_certificate') {
    const inspection = await InspectionModel.findOne({ orderId: order._id }).sort({ updatedAt: -1 }).lean();
    const report = inspection?.report as {
      certificateNo?: string; grade?: string; result?: string; remarks?: string;
      net?: { value?: number; unit?: string; base?: number }; at?: Date;
    } | undefined;
    facts.certificateNo = stored.certificateNo || report?.certificateNo || '';
    facts.grade = stored.grade || report?.grade || order.sell?.grade || '';
    facts.net = stored.net || qtyText(report?.net) || qtyText(order.sell?.qty);
    facts.result = stored.result || report?.result || '';
    facts.remarks = stored.remarks || report?.remarks || '';
    facts.inspectedAt = report?.at ? new Date(report.at).toISOString() : '';
    facts.lotId = order.reference;
  }
  if (doc.type === 'payment_advice') {
    facts.amount = moneyText(stored.amount || order.pricing?.lockedTotal || order.total);
    facts.payoutRef = stored.payoutRef || '';
  }
  return facts;
}

function renderData(doc: IIssuedDocument, order: IOrder | null | undefined, facts: DocFacts) {
  const title = String(facts.title || doc.type.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()));
  const orderRef = order?.reference ?? String(facts.orderRef || doc.entity.id);
  const summary = pack([
    kept('Order', orderRef),
    kept('Seller', facts.sellerName),
    kept('Buyer', facts.buyerName),
    kept('Product', facts.product),
    kept('Status', order?.status),
  ]);
  let sections: { heading: string; rows: { label: string; value: unknown }[] }[];
  if (doc.type === 'tax_invoice') {
    const lines = Array.isArray(facts.lines) ? facts.lines as { name?: string; qty?: string; price?: string }[] : [];
    sections = [
      { heading: 'Invoice', rows: pack([kept('Invoice number', doc.number), kept('Issued', doc.issuedAt.toISOString()), kept('Order', orderRef), kept('Tax rate', facts.rate === '' || facts.rate == null ? '' : `${facts.rate}%`)]) },
      { heading: 'Lines', rows: lines.map((line) => ({ label: String(line.name || 'Line'), value: [line.qty, line.price].filter(Boolean).join(' · ') })) },
      { heading: 'Totals', rows: pack([kept('Subtotal', facts.subtotal), kept('Tax', facts.tax), kept('Total', facts.total)]) },
    ];
  } else if (doc.type === 'payment_advice') {
    sections = [{
      heading: 'Payment advice',
      rows: pack([kept('Advice number', doc.number), kept('Order', orderRef), kept('Seller', facts.sellerName), kept('Product', facts.product), kept('Amount', facts.amount), kept('Payout reference', facts.payoutRef), kept('Method', facts.method), kept('Account holder', facts.holder), kept('Bank', facts.bankName), kept('Account', facts.account), kept('IFSC / SWIFT', facts.ifsc), kept('Issued', doc.issuedAt.toISOString())]),
    }];
  } else if (doc.type === 'inspection_report' || doc.type === 'test_certificate') {
    sections = [{
      heading: 'Inspection',
      rows: pack([kept('Report number', facts.certificateNo || doc.number), kept('Order / lot', facts.lotId || orderRef), kept('Seller', facts.sellerName), kept('Product', facts.product), kept('Grade', facts.grade), kept('Net quantity', facts.net), kept('Result', facts.result), kept('Remarks', facts.remarks), kept('Inspected', facts.inspectedAt), kept('Issued', doc.issuedAt.toISOString())]),
    }];
  } else {
    sections = [
      { heading: 'Summary', rows: summary.length ? summary : [{ label: 'Order', value: orderRef }] },
      ...(doc.data ? [{ heading: 'Details', rows: Object.entries(doc.data).map(([label, value]) => ({ label, value })) }] : []),
    ];
  }
  return {
    title,
    number: doc.number,
    version: doc.version,
    status: doc.status,
    issuedAt: doc.issuedAt.toISOString(),
    parties: {
      customerNo: order?.customerNo,
      orderRef,
      seller: facts.sellerName || undefined,
      buyer: facts.buyerName || undefined,
    },
    sections,
    data: facts,
  };
}

/** Minimal valid PDF without external libs — embeds the JSON render as text. */
export function renderPdfBuffer(payload: Record<string, unknown>): Buffer {
  const text = JSON.stringify(payload, null, 2)
    .replace(/[()\\]/g, (c) => `\\${c}`)
    .slice(0, 3500);
  const stream = `BT /F1 10 Tf 40 750 Td (${text.replace(/\n/g, ') Tj T* (')}) Tj ET`;
  const objects = [
    '1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n',
    '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n',
    '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n',
    `4 0 obj<< /Length ${Buffer.byteLength(stream)} >>stream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(pdf);
}

export const v2DocumentsService = {
  async listForOrder(userId: string, orderRef: string) {
    const order =
      (await OrderModel.findOne({ reference: orderRef, userId }).lean<IOrder>()) ??
      (await OrderModel.findOne({ _id: orderRef, userId }).lean<IOrder>());
    if (!order) throw notFound('order/not-found', 'Order not found');
    const rows = await IssuedDocumentModel.find({
      'entity.type': 'order',
      'entity.id': order._id,
      status: { $in: ['issued', 'processing', 'replaced'] },
    })
      .sort({ issuedAt: -1 })
      .lean<IIssuedDocument[]>();
    return { items: rows.map(summary) };
  },

  async getByNumber(input: { number: string; userId?: string; staff?: boolean; format?: 'json' | 'pdf' }) {
    const doc =
      (await IssuedDocumentModel.findOne({ number: input.number, status: { $in: ['issued', 'processing', 'replaced'] } })
        .sort({ version: -1 })
        .lean<IIssuedDocument>()) ??
      (await IssuedDocumentModel.findOne({ number: input.number }).sort({ version: -1 }).lean<IIssuedDocument>());
    if (!doc) throw notFound('document/not-available', 'Document not found');

    let order: IOrder | null = null;
    if (doc.entity.type === 'order') {
      order = await OrderModel.findById(doc.entity.id).lean<IOrder>();
    }
    if (!input.staff) {
      const ownerId = doc.userId ?? order?.userId;
      if (!input.userId || !ownerId || ownerId !== input.userId) {
        // public lot docs allowed when entity.type === 'product'
        if (doc.entity.type !== 'product') throw forbidden('auth/forbidden', 'Not your document');
      }
    }

    const payload = renderData(doc, order, await loadFacts(doc, order));
    if (input.format === 'pdf') {
      return { kind: 'pdf' as const, buffer: renderPdfBuffer(payload), filename: `${doc.number}.pdf` };
    }
    return { kind: 'json' as const, document: payload };
  },

  async issueFromOrder(input: {
    orderId: string;
    type: IssuedDocumentType;
    userId?: string;
    actor: ActorRef;
    data?: Record<string, unknown>;
  }) {
    const order = await OrderModel.findById(input.orderId).lean<IOrder>();
    if (!order) throw notFound('order/not-found', 'Order not found');
    const number = await references.document(TYPE_PREFIX[input.type] ?? 'DOC');
    const doc = await IssuedDocumentModel.create({
      number,
      type: input.type,
      entity: { type: 'order', id: order._id },
      userId: input.userId ?? order.userId,
      version: 1,
      status: 'issued',
      data: {
        orderRef: order.reference,
        total: order.pricing?.lockedTotal ?? order.total,
        ...input.data,
      },
      issuedBy: input.actor,
      issuedAt: now(),
    });
    return summary(doc.toObject() as IIssuedDocument);
  },

  async adminList(q: { status?: string; type?: string; search?: string }) {
    const filter: Record<string, unknown> = {};
    if (q.status) filter.status = q.status;
    if (q.type) filter.type = q.type;
    if (q.search) filter.number = new RegExp(q.search, 'i');
    const rows = await IssuedDocumentModel.find(filter).sort({ issuedAt: -1 }).limit(100).lean<IIssuedDocument[]>();
    return { items: rows.map(summary) };
  },

  async reissue(number: string, reason: string, actor: ActorRef) {
    const prev = await IssuedDocumentModel.findOne({ number, status: 'issued' }).lean<IIssuedDocument>();
    if (!prev) throw notFound('document/not-available', 'Issued document not found');
    const nextVersion = prev.version + 1;
    const flipped = await IssuedDocumentModel.updateOne(
      { _id: prev._id, status: 'issued' },
      { $set: { status: 'replaced', cancelReason: reason } },
    );
    if (!flipped.modifiedCount) throw notFound('document/not-available', 'Issued document not found');
    try {
      const created = await IssuedDocumentModel.create({
        number,
        type: prev.type,
        entity: prev.entity,
        userId: prev.userId,
        version: nextVersion,
        status: 'issued',
        fileId: prev.fileId,
        data: { ...(prev.data ?? {}), reissueReason: reason },
        issuedBy: actor,
        issuedAt: now(),
      });
      await IssuedDocumentModel.updateOne({ _id: prev._id }, { $set: { replacedBy: created._id } });
      return summary(created.toObject() as IIssuedDocument);
    } catch (err) {
      await IssuedDocumentModel.updateOne({ _id: prev._id }, { $set: { status: 'issued' }, $unset: { cancelReason: '' } });
      throw err;
    }
  },

  async cancel(number: string, reason: string, _actor: ActorRef) {
    const doc = await IssuedDocumentModel.findOne({ number, status: 'issued' });
    if (!doc) throw notFound('document/not-available', 'Issued document not found');
    doc.status = 'cancelled';
    doc.cancelReason = reason;
    await doc.save();
    return summary(doc.toObject() as IIssuedDocument);
  },
};

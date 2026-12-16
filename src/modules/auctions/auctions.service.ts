import type { FilterQuery } from 'mongoose';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../../common/errors/app-error.js';
import { idempotencyScope, runIdempotent } from '../../common/idempotency/idempotency.js';
import type { ApiClient } from '../../common/middleware/request-context.js';
import { addMs, MINUTE_MS, now } from '../../common/utils/clock.js';
import { opaqueId } from '../../common/utils/ids.js';
import { references } from '../../common/utils/references.js';
import { logger } from '../../config/logger.js';
import { auctionHub } from '../../realtime/auction-hub.js';
import { AuctionModel, type AuctionStatus, type BidKind, type IAuction, type IBid } from '../../models/auction.model.js';
import { ProductModel } from '../../models/catalog.model.js';
import { productCatalogImage } from '../catalog/product.mapper.js';
import { recordAudit } from '../audit/audit.service.js';
import { notifyUser } from '../notifications/notifications.service.js';
import { ordersService } from '../orders/orders.service.js';
import { v2DocumentsService } from '../documents/v2.documents.service.js';
import { IssuedDocumentModel } from '../../models/workflow.model.js';
import { sameActorId } from './auction-ids.js';
import { auctionErrors, auctionMachine, bidderLabel, effectiveState, extendedCloseTime, nextValidBidMinor, reserveMet } from './auction.rules.js';
import type { EffectiveState } from './auction.rules.js';
import { auctionsRepository as repo } from './auctions.repository.js';

export type ListState = 'live' | 'upcoming' | 'ended';

const httpImage = (url?: string | null): string | null => (url && /^https?:\/\//i.test(url) ? url : null);

/** Auction cards use the auction photo, then the linked lot's catalogue image (S3 or the public lot-media URL). */
async function applyCoverImages(rows: IAuction[]): Promise<void> {
  const missing = rows.filter((a) => !httpImage(a.imageUrl) && a.productId);
  const ids = [...new Set(missing.map((a) => String(a.productId)))];
  if (!ids.length) {
    for (const a of rows) {
      const own = httpImage(a.imageUrl);
      if (own) a.imageUrl = own;
    }
    return;
  }
  const objectIds = ids.filter((id) => /^[a-f0-9]{24}$/i.test(id));
  const products = await ProductModel.find({
    $or: [...(objectIds.length ? [{ _id: { $in: objectIds } }] : []), { reference: { $in: ids } }],
  })
    .select('_id reference imageUrl media')
    .lean();
  const byKey = new Map<string, string>();
  for (const p of products) {
    const url = productCatalogImage(p);
    if (!url) continue;
    byKey.set(String(p._id), url);
    if (p.reference) byKey.set(p.reference, url);
  }
  for (const a of rows) {
    const cover = httpImage(a.imageUrl) || (a.productId ? byKey.get(String(a.productId)) : undefined);
    if (cover) a.imageUrl = cover;
  }
}

async function lotCover(productId?: string): Promise<string | undefined> {
  if (!productId) return undefined;
  const objectId = /^[a-f0-9]{24}$/i.test(productId);
  const p = await ProductModel.findOne(objectId ? { $or: [{ _id: productId }, { reference: productId }] } : { reference: productId }).select('imageUrl media').lean();
  return p ? productCatalogImage(p) ?? undefined : undefined;
}

export type PlaceBidResult = {
  bid: { id: string; amountMinor: number; currency: string; placedAt: string; kind: BidKind; leading: boolean };
  auction: { highestMinor: number; bidCount: number; closesAt: string; version: number; currency: string };
  isHighestBidder: boolean;
  minimumNextMinor: number;
};

export type PlaceBidInput = {
  auctionId: string;
  userId: string;
  client: ApiClient;
  amountMinor: number;
  currency: string;
  /** Mobile optimistic concurrency token; web omits it and relies on server-side retry. */
  expectedVersion?: number;
  idempotencyKey: string;
};

const MAX_WEB_RETRIES = 25;
const MAX_AUTOBID_STEPS = 60;

type CloseActor = { staffId: string; name: string } | null;
type LeadingBid = { bidId: string; bidderId: string; amountMinor: number; placedAt: Date };

/** Issues the auction result certificate once the settlement order exists. Idempotent per order. */
async function issueAuctionResultCertificate(a: IAuction, actor?: CloseActor): Promise<void> {
  const orderId = a.outcome?.settlementOrderId;
  if (!orderId || a.outcome?.result !== 'sold') return;
  const existing = await IssuedDocumentModel.findOne({
    type: 'auction_result',
    'entity.type': 'order',
    'entity.id': orderId,
    status: { $in: ['issued', 'processing'] },
  })
    .select('_id')
    .lean();
  if (existing) return;
  await v2DocumentsService.issueFromOrder({
    orderId,
    type: 'auction_result',
    userId: a.outcome?.winnerId,
    actor: actor
      ? { kind: 'staff', id: actor.staffId, name: actor.name }
      : { kind: 'system', id: 'auction-finalize' },
    data: {
      auctionId: a._id,
      auctionRef: a.reference,
      auctionName: a.name,
      winningMinor: a.outcome?.winningMinor ?? a.highest?.amountMinor ?? null,
      currency: a.currency,
      orderRef: a.outcome?.settlementOrderRef,
    },
  });
}

function moneyText(amountMinor: number | undefined, currency: string): string {
  if (amountMinor == null) return '';
  return (amountMinor / 100).toLocaleString('en-US', { style: 'currency', currency });
}

function ageMs(value: Date | undefined): number {
  if (!value) return Number.POSITIVE_INFINITY;
  return now().getTime() - new Date(value).getTime();
}

function stateFilter(state: ListState, at: Date): FilterQuery<IAuction> {
  switch (state) {
    case 'live':
      return { status: { $in: ['scheduled', 'live'] }, opensAt: { $lte: at }, closesAt: { $gt: at } };
    case 'upcoming':
      return { status: 'scheduled', opensAt: { $gt: at } };
    case 'ended':
      return { $or: [{ status: 'ended' }, { status: { $in: ['scheduled', 'live'] }, closesAt: { $lte: at } }] };
  }
}

const sortFor = (s: ListState): Record<string, 1 | -1> => (s === 'live' ? { closesAt: 1 } : s === 'upcoming' ? { opensAt: 1 } : { closesAt: -1 });

function currentSnapshot(a: IAuction) {
  return {
    highestBid: { amount: a.highest?.amountMinor ?? a.startingBid.amountMinor, currency: a.currency, scale: 2 },
    version: a.version,
    closesAt: a.closesAt.toISOString(),
  };
}

export const auctionsService = {
  /* ─────────────── lifecycle ─────────────── */

  async create(input: {
    name: string;
    quantityGrams: number;
    startingBidMinor: number;
    minimumIncrementMinor: number;
    reserveMinor?: number;
    currency?: string;
    opensAt: Date;
    closesAt: Date;
    productId?: string;
    grade?: string;
    origin?: string;
    description?: string;
    imageUrl?: string;
    assured?: boolean;
    status?: AuctionStatus;
  }): Promise<IAuction> {
    const currency = input.currency ?? 'USD';
    if (input.closesAt <= input.opensAt) throw unprocessable('closesAt must be after opensAt', { closesAt: 'Must be after opensAt' });
    const inc = input.minimumIncrementMinor;
    const imageUrl = httpImage(input.imageUrl) ?? (await lotCover(input.productId));
    return repo.insert({
      reference: await references.auction(),
      name: input.name,
      productId: input.productId,
      quantityGrams: input.quantityGrams,
      grade: input.grade,
      origin: input.origin,
      description: input.description,
      imageUrl,
      assured: input.assured ?? false,
      currency,
      startingBid: { amountMinor: input.startingBidMinor, currency },
      minimumIncrement: { amountMinor: inc, currency },
      quickIncrements: [inc, inc * 2.5, inc * 5].map((n) => Math.round(n)),
      reserve: input.reserveMinor !== undefined ? { amountMinor: input.reserveMinor, currency } : undefined,
      opensAt: input.opensAt,
      closesAt: input.closesAt,
      originalClosesAt: input.closesAt,
      status: input.status ?? 'scheduled',
      version: 0,
      bidCount: 0,
      extensions: 0,
      specs: [],
      badges: input.assured ? [{ kind: 'assured', label: 'Mineral Bridge Assured' }] : [],
      settlementTerms: 'Escrow · 48h after close',
      mediaCount: 0,
    });
  },

  /** Admin/system status change guarded by the state machine (409 on illegal moves). */
  async extend(auctionId: string, hours: number): Promise<IAuction> {
    if (!(hours > 0) || hours > 168) {
      throw unprocessable('hours must be between 0 and 168', { hours: 'invalid' });
    }
    const a = await repo.findById(auctionId);
    if (!a) throw notFound('auction/not-found', 'Auction not found');
    if (a.status === 'ended' || a.status === 'cancelled' || a.status === 'draft') {
      throw conflict('auction/not-extendable', 'This auction cannot be extended.');
    }
    const closesAt = new Date(a.closesAt.getTime() + hours * 3_600_000);
    const updated = await repo.cas(
      { _id: a._id, version: a.version },
      { $set: { closesAt }, $inc: { version: 1, extensions: 1 } },
    );
    if (!updated) throw conflict('auction/concurrent-update', 'Auction changed; retry');
    auctionHub.extended({ auctionId: a._id, closesAt: updated.closesAt.toISOString(), version: updated.version });
    return updated;
  },

  async transition(auctionId: string, to: AuctionStatus, actor: CloseActor = null): Promise<IAuction> {
    const a = await repo.findById(auctionId);
    if (!a) throw notFound('auction/not-found', 'Auction not found');
    // Closing is idempotent. A second close returns the same winner instead of opening a second result.
    if (to === 'ended') {
      if (a.status === 'cancelled' || a.status === 'draft') auctionMachine.assert(a.status, to);
      else if (a.status !== 'ended') {
        auctionMachine.assert(a.status, 'ended');
        const at = now();
        const set: Record<string, unknown> = { status: 'ended' };
        if (a.closesAt.getTime() > at.getTime()) set.closesAt = at;
        await repo.cas({ _id: a._id, version: a.version, status: a.status }, { $set: set, $inc: { version: 1 } });
      }
      const done = await this.finalize(a._id, { force: true, actor });
      if (!done) throw notFound('auction/not-found', 'Auction not found');
      return done;
    }
    auctionMachine.assert(a.status, to);
    const at = now();
    const set: Record<string, unknown> = { status: to };
    if (to === 'live' && a.opensAt > at) set.opensAt = at;
    const updated = await repo.cas({ _id: a._id, version: a.version, status: a.status }, { $set: set, $inc: { version: 1 } });
    if (!updated) throw conflict('auction/concurrent-update', 'Auction changed; retry');
    return updated;
  },

  async get(auctionId: string): Promise<IAuction> {
    const a = await repo.findById(auctionId);
    if (!a) throw notFound('auction/not-found', 'Auction not found');
    const settled = await this.ensureFinalized(a);
    await applyCoverImages([settled]);
    return settled;
  },

  /** Lazily settle an auction whose clock has run out (idempotent; also run by the sweeper). */
  async ensureFinalized(a: IAuction): Promise<IAuction> {
    if (a.status === 'draft' || a.status === 'cancelled') return a;
    if (a.outcome?.finalizedAt) {
      const hadOrder = Boolean(a.outcome.settlementOrderId);
      const settled = await this.attachSettlement(a);
      if (!hadOrder && settled.outcome?.settlementOrderId && !settled.outcome.notifiedAt) return this.announce(settled);
      return settled;
    }
    if (a.closesAt.getTime() > now().getTime() && a.status !== 'ended') return a;
    return (await this.finalize(a._id)) ?? a;
  },

  /**
   * Highest accepted bid. The bid collection is the source of truth; the denormalised
   * `highest` pointer is used only when the bid row is missing. Ties go to the earlier bid.
   */
  async leadingBid(a: IAuction): Promise<LeadingBid | null> {
    const row = await repo.highestValidBid(a._id);
    const fromBids: LeadingBid | null = row
      ? { bidId: row._id, bidderId: row.bidderId, amountMinor: row.amountMinor, placedAt: new Date(row.placedAt) }
      : null;
    const fromDoc: LeadingBid | null = a.highest?.bidderId && a.highest.amountMinor
      ? { bidId: a.highest.bidId, bidderId: a.highest.bidderId, amountMinor: a.highest.amountMinor, placedAt: new Date(a.highest.placedAt) }
      : null;
    if (!fromBids) return fromDoc;
    if (!fromDoc) return fromBids;
    if (fromBids.amountMinor !== fromDoc.amountMinor) return fromBids.amountMinor > fromDoc.amountMinor ? fromBids : fromDoc;
    return fromBids.placedAt.getTime() <= fromDoc.placedAt.getTime() ? fromBids : fromDoc;
  },

  /**
   * Creates the buy-workflow settlement order for a sold auction.
   * The outcome is written first. If order creation fails, the next call retries
   * instead of treating the missing order as "reserve not met".
   */
  async attachSettlement(a: IAuction): Promise<IAuction> {
    if (a.outcome?.result !== 'sold' || !a.outcome.winnerId) return a;
    if (a.outcome.settlementOrderId) {
      await ordersService.ensureAuctionSettlementWorkflow(a.outcome.settlementOrderId);
      await issueAuctionResultCertificate(a).catch((err) =>
        logger.error({ err, auctionId: a._id }, 'Auction result certificate issue failed'),
      );
      return a;
    }
    const amountMinor = a.outcome.winningMinor ?? a.highest?.amountMinor;
    if (!amountMinor) return a;
    const order = await ordersService.createAuctionSettlementOrder({
      auctionId: a._id,
      name: a.name,
      imageUrl: a.imageUrl,
      grams: a.quantityGrams,
      winnerId: a.outcome.winnerId,
      amountMinor,
      currency: a.currency,
      productId: a.productId,
    });
    const final = (await repo.cas(
      { _id: a._id, 'outcome.settlementOrderId': { $exists: false } },
      { $set: { 'outcome.settlementOrderId': order._id, 'outcome.settlementOrderRef': order.reference } },
    )) ?? (await repo.findById(a._id)) ?? a;
    await issueAuctionResultCertificate(final).catch((err) =>
      logger.error({ err, auctionId: a._id }, 'Auction result certificate issue failed'),
    );
    return final;
  },

  /**
   * One notification pass per auction, after the outcome is stored.
   * The winner is told they won. Other bidders are told the result without the winner's identity.
   */
  async announce(a: IAuction): Promise<IAuction> {
    if (!a.outcome?.finalizedAt || a.outcome.notifiedAt) return a;
    const claimed = await repo.cas(
      { _id: a._id, 'outcome.finalizedAt': { $exists: true }, 'outcome.notifiedAt': { $exists: false } },
      { $set: { 'outcome.notifiedAt': now() } },
    );
    if (!claimed?.outcome) return (await repo.findById(a._id)) ?? a;
    const result = claimed.outcome.result;
    const amount = claimed.outcome.winningMinor ?? claimed.highest?.amountMinor;
    const price = moneyText(amount, claimed.currency);
    const bidders = await repo.bidderIds(claimed._id);
    const winnerId = claimed.outcome.winnerId;
    if (result === 'sold' && winnerId) {
      void notifyUser(winnerId, {
        event: 'auction.won',
        title: `You won ${claimed.name}`,
        body: price ? `Your winning bid of ${price} is confirmed. Proceed to payment.` : 'You won this auction. Proceed to payment.',
        target: { type: 'auction', id: claimed._id },
        data: { auctionId: claimed._id, orderId: claimed.outcome.settlementOrderId, orderRef: claimed.outcome.settlementOrderRef, outcome: 'won' },
      });
      for (const id of bidders) {
        if (sameActorId(id, winnerId)) continue;
        void notifyUser(String(id), {
          event: 'auction.result',
          title: `${claimed.name} has closed`,
          body: price ? `You did not win. The winning bid was ${price}.` : 'You did not win this auction.',
          target: { type: 'auction', id: claimed._id },
          data: { auctionId: claimed._id, outcome: 'lost' },
        });
      }
    } else if (result === 'reserve_not_met') {
      for (const id of bidders) {
        void notifyUser(String(id), {
          event: 'auction.result',
          title: `${claimed.name} did not sell`,
          body: price ? `The reserve was not met. The highest bid was ${price}.` : 'The reserve was not met, so there is no winner.',
          target: { type: 'auction', id: claimed._id },
          data: { auctionId: claimed._id, outcome: 'reserve_not_met' },
        });
      }
    }
    return claimed;
  },

  async finalize(auctionId: string, opts: { force?: boolean; actor?: CloseActor } = {}): Promise<IAuction | null> {
    for (let i = 0; i < 4; i++) {
      const a = await repo.findById(auctionId);
      if (!a || a.status === 'draft' || a.status === 'cancelled') return a;
      if (a.outcome?.finalizedAt) {
        const settled = await this.attachSettlement(a);
        const age = ageMs(settled.outcome?.finalizedAt);
        if (!settled.outcome?.notifiedAt && age >= 0 && age < 2 * 60_000) return this.announce(settled);
        return settled;
      }
      const at = now();
      const due = Boolean(opts.force) || a.status === 'ended' || a.closesAt.getTime() <= at.getTime();
      if (!due) return a;
      const selected = await this.leadingBid(a);
      const met = Boolean(selected && (!a.reserve || selected.amountMinor >= a.reserve.amountMinor));
      const result = !selected ? 'no_bids' : met ? 'sold' : 'reserve_not_met';
      const closesAt = a.closesAt.getTime() > at.getTime() ? at : a.closesAt;
      const outcome: NonNullable<IAuction['outcome']> = { result, finalizedAt: at };
      if (result === 'sold' && selected) {
        outcome.winnerId = selected.bidderId;
        outcome.winningMinor = selected.amountMinor;
      }
      const updated = await repo.cas(
        { _id: a._id, version: a.version, 'outcome.finalizedAt': { $exists: false } },
        {
          $set: {
            status: 'ended',
            closesAt,
            ...(selected ? { highest: selected } : {}),
            outcome,
          },
          $inc: { version: 1 },
        },
      );
      if (!updated) continue;
      let settled = updated;
      if (result === 'sold' && updated.highest) {
        try {
          settled = await this.attachSettlement(updated);
        } catch (err) {
          auctionHub.closed({
            auctionId: a._id,
            result,
            winnerId: updated.outcome?.winnerId ?? null,
            winningMinor: updated.outcome?.winningMinor ?? null,
            currency: a.currency,
            settlementOrderId: null,
          });
          throw err;
        }
      }
      const announced = await this.announce(settled);
      auctionHub.closed({
        auctionId: a._id,
        result,
        winnerId: announced.outcome?.winnerId ?? null,
        winningMinor: announced.outcome?.winningMinor ?? announced.highest?.amountMinor ?? null,
        currency: a.currency,
        settlementOrderId: announced.outcome?.settlementOrderId ?? null,
      });
      await recordAudit({
        actor: opts.actor ? { staffId: opts.actor.staffId, name: opts.actor.name } : null,
        category: 'orders',
        action: result === 'sold' ? 'Auction closed — winner declared' : result === 'reserve_not_met' ? 'Auction closed — reserve not met' : 'Auction closed — no bids',
        record: { type: 'auction', id: a._id, label: a.reference },
        after: { result, winnerId: announced.outcome?.winnerId ?? null, winningMinor: announced.outcome?.winningMinor ?? null, settlementOrderId: announced.outcome?.settlementOrderId ?? null },
        activity: { text: `Auction ${a.reference} closed`, meta: result, kind: 'auction', ref: { type: 'auction', id: a._id } },
      }).catch((err) => logger.error({ err, auctionId: a._id }, 'Auction close audit failed'));
      return announced;
    }
    const last = await repo.findById(auctionId);
    if (!last?.outcome?.finalizedAt) return last;
    const settled = await this.attachSettlement(last);
    return settled.outcome?.notifiedAt ? settled : this.announce(settled);
  },

  /** Scheduler hook: finalise every auction whose clock has run out. */
  async sweepDue(limit = 100): Promise<number> {
    const due = await repo.list(
      {
        $or: [
          { status: { $in: ['scheduled', 'live', 'paused'] }, closesAt: { $lte: now() }, 'outcome.finalizedAt': { $exists: false } },
          { status: 'ended', 'outcome.finalizedAt': { $exists: false } },
        ],
      },
      { closesAt: 1 },
      0,
      limit,
    );
    for (const a of due.rows) await this.finalize(a._id);
    const unsettled = await repo.list(
      { 'outcome.result': 'sold', 'outcome.winnerId': { $exists: true }, 'outcome.settlementOrderId': { $exists: false } },
      { closesAt: 1 },
      0,
      limit,
    );
    for (const a of unsettled.rows) await this.ensureFinalized(a);
    return due.rows.length + unsettled.rows.length;
  },

  /** Edits a scheduled, paused, or draft auction that has not received a bid. */
  async updateOpen(idOrRef: string, patch: {
    quantityGrams?: number;
    startingBidMinor?: number;
    stepMinor?: number;
    reserveMinor?: number | null;
    opensAt?: string;
    closesAt?: string;
  }): Promise<IAuction> {
    const auction = await AuctionModel.findOne({ $or: [{ _id: idOrRef }, { reference: idOrRef }] }).lean<IAuction>();
    if (!auction) throw notFound('auction/not-found', 'Auction not found');
    if (auction.status !== 'scheduled' && auction.status !== 'paused' && auction.status !== 'draft') {
      throw conflict('auction/not-editable', 'Only a scheduled or paused auction with no bids can be edited.');
    }
    if ((auction.bidCount ?? 0) > 0) throw conflict('auction/has-bids', 'This auction already has bids.');
    const set: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};
    if (patch.quantityGrams != null) {
      if (!(patch.quantityGrams > 0)) throw unprocessable('Quantity must be greater than 0.', { quantityGrams: 'Invalid' });
      set.quantityGrams = patch.quantityGrams;
    }
    if (patch.startingBidMinor != null) {
      if (!(patch.startingBidMinor > 0)) throw unprocessable('Starting bid must be greater than 0.', { startingBidMinor: 'Invalid' });
      set.startingBid = { amountMinor: Math.round(patch.startingBidMinor), currency: auction.currency, scale: 2 };
    }
    if (patch.stepMinor != null) {
      if (!(patch.stepMinor > 0)) throw unprocessable('Bid step must be greater than 0.', { stepMinor: 'Invalid' });
      set.minimumIncrement = { amountMinor: Math.round(patch.stepMinor), currency: auction.currency, scale: 2 };
    }
    if (patch.reserveMinor === null || patch.reserveMinor === 0) unset.reserve = 1;
    else if (patch.reserveMinor != null) {
      if (patch.reserveMinor < 0) throw unprocessable('Reserve cannot be negative.', { reserveMinor: 'Invalid' });
      set.reserve = { amountMinor: Math.round(patch.reserveMinor), currency: auction.currency, scale: 2 };
    }
    const opensAt = patch.opensAt ? new Date(patch.opensAt) : new Date(auction.opensAt);
    const closesAt = patch.closesAt ? new Date(patch.closesAt) : new Date(auction.closesAt);
    if (Number.isNaN(opensAt.getTime()) || Number.isNaN(closesAt.getTime()) || closesAt.getTime() <= opensAt.getTime()) {
      throw unprocessable('The close time must be after the open time.', { closesAt: 'Invalid' });
    }
    if (patch.opensAt) set.opensAt = opensAt;
    if (patch.closesAt) set.closesAt = closesAt;
    if (!Object.keys(set).length && !Object.keys(unset).length) return auction;
    const updated = await AuctionModel.findOneAndUpdate(
      { _id: auction._id, bidCount: auction.bidCount ?? 0, status: auction.status },
      { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}), $inc: { version: 1 } },
      { new: true },
    ).lean<IAuction>();
    if (!updated) throw conflict('auction/concurrent-update', 'Auction changed; retry');
    return updated;
  },

  startSweeper(intervalMs = 5_000): () => void {
    const t = setInterval(() => void this.sweepDue().catch(() => undefined), intervalMs);
    t.unref();
    return () => clearInterval(t);
  },

  /* ─────────────── queries ─────────────── */

  async list(q: { states: ListState[]; skip: number; limit: number }) {
    const at = now();
    const states = q.states.length ? q.states : (['live'] as ListState[]);
    const filter: FilterQuery<IAuction> = states.length === 1 ? stateFilter(states[0]!, at) : { $or: states.map((s) => stateFilter(s, at)) };
    const { rows, total } = await repo.list(filter, sortFor(states[0]!), q.skip, q.limit);
    await applyCoverImages(rows);
    const [live, upcoming, ended] = await Promise.all((['live', 'upcoming', 'ended'] as ListState[]).map((s) => repo.count(stateFilter(s, at))));
    return { rows, total, counts: { live: live ?? 0, upcoming: upcoming ?? 0, ended: ended ?? 0 } };
  },

  async viewer(userId: string | undefined, auctions: IAuction[]) {
    if (!userId || auctions.length === 0) return null;
    const ids = auctions.map((a) => a._id);
    const [best, autos, reminders] = await Promise.all([repo.viewerBest(userId, ids), repo.viewerAutoBids(userId, ids), repo.viewerReminders(userId, ids)]);
    return {
      userId,
      best,
      autoBids: new Map(autos.map((x) => [x.auctionId, x.ceilingMinor])),
      reminders: new Set(reminders.map((x) => x.auctionId)),
    };
  },

  listBids: (auctionId: string, skip: number, limit: number) => repo.listBids(auctionId, skip, limit),

  async myBids(userId: string, filter: 'active' | 'won' | 'lost' | undefined, skip: number, limit: number) {
    const entries = await repo.auctionsBidOn(userId);
    const found = await repo.findMany(entries.map((e) => e.auctionId));
    await applyCoverImages(found);
    const auctions = new Map(found.map((a) => [a._id, a]));
    const rows: { auction: IAuction; yourBidMinor: number; status: 'leading' | 'outbid' | 'won' | 'lost' | 'reserve_not_met' | 'closed' }[] = [];
    for (const e of entries) {
      let a = auctions.get(e.auctionId);
      if (!a) continue;
      a = await this.ensureFinalized(a);
      const st = effectiveState(a, now());
      const youAreHighest = sameActorId(a.highest?.bidderId, userId);
      const won = a.outcome?.result === 'sold' && sameActorId(a.outcome.winnerId, userId);
      const status = st !== 'ended'
        ? (youAreHighest ? 'leading' : 'outbid')
        : won
          ? 'won'
          : a.outcome?.result === 'reserve_not_met'
            ? 'reserve_not_met'
            : a.outcome?.result === 'no_bids'
              ? 'closed'
              : 'lost';
      rows.push({ auction: a, yourBidMinor: e.best, status });
    }
    const counts = {
      active: rows.filter((r) => r.status === 'leading' || r.status === 'outbid').length,
      won: rows.filter((r) => r.status === 'won').length,
      lost: rows.filter((r) => r.status === 'lost').length,
    };
    const filtered = rows.filter((r) => (!filter ? true : filter === 'active' ? r.status === 'leading' || r.status === 'outbid' : r.status === filter));
    return { rows: filtered.slice(skip, skip + limit), total: filtered.length, counts };
  },

  async resultFor(auctionId: string, userId: string) {
    const a = await this.get(auctionId);
    if (effectiveState(a, now()) !== 'ended') {
      throw conflict('auction/not-closed', 'This auction has not closed yet.', { current: { closesAt: a.closesAt.toISOString() } });
    }
    const best = (await repo.viewerBest(userId, [a._id])).get(a._id);
    const sold = a.outcome?.result === 'sold';
    const won = sold && sameActorId(a.outcome?.winnerId, userId);
    const outcome = won ? 'won' : a.outcome?.result === 'reserve_not_met' && best !== undefined ? 'reserve_not_met' : best === undefined ? 'not_participated' : 'lost';
    return { auction: a, outcome, yourLastBidMinor: best ?? null, winningMinor: a.outcome?.winningMinor ?? null, settlementOrderId: won ? (a.outcome?.settlementOrderId ?? null) : null, unsold: !sold };
  },

  /* ─────────────── bidding ─────────────── */

  /**
   * Place a bid. Idempotent per `(user, auction, Idempotency-Key)`.
   *
   * Concurrency model: the auction document is the serialisation point. A bid is accepted with a
   * single compare-and-set on `version` (plus state/time guards in the same filter), so two
   * concurrent bids can never both be accepted against the same highest bid. Mobile clients send
   * the `version` they saw (409 `auction/outbid` with `current` when stale); web clients are
   * transparently retried against the fresh price until their amount stops being valid.
   */
  async placeBid(input: PlaceBidInput): Promise<{ result: PlaceBidResult; replayed: boolean }> {
    const outcome = await runIdempotent<PlaceBidResult>({
      scope: idempotencyScope(input.userId, 'bid', input.auctionId),
      key: input.idempotencyKey,
      body: { amountMinor: input.amountMinor, currency: input.currency, version: input.expectedVersion ?? null },
      successStatus: 201,
      fn: () => this.placeBidOnce(input),
    });
    return { result: outcome.result, replayed: outcome.replayed };
  },

  async placeBidOnce(input: PlaceBidInput): Promise<PlaceBidResult> {
    let lostRaces = 0;
    for (let attempt = 0; attempt <= MAX_WEB_RETRIES; attempt++) {
      const res = await this.tryPlace({
        auctionId: input.auctionId,
        bidderId: input.userId,
        client: input.client,
        amountMinor: input.amountMinor,
        currency: input.currency,
        kind: 'manual',
        expectedVersion: input.expectedVersion,
        idempotencyKey: input.idempotencyKey,
        lostRaces,
      });
      if (!res.ok) {
        lostRaces++;
        continue;
      }
      await this.afterBid(res.auction, res.bid, res.previous);
      await this.resolveAutoBids(input.auctionId);
      const fresh = (await repo.findById(input.auctionId)) ?? res.auction;
      return {
        bid: {
          id: res.bid._id,
          amountMinor: res.bid.amountMinor,
          currency: res.bid.currency,
          placedAt: res.bid.placedAt.toISOString(),
          kind: res.bid.kind,
          leading: fresh.highest?.bidId === res.bid._id,
        },
        auction: { highestMinor: fresh.highest?.amountMinor ?? 0, bidCount: fresh.bidCount, closesAt: fresh.closesAt.toISOString(), version: fresh.version, currency: fresh.currency },
        isHighestBidder: fresh.highest?.bidderId === input.userId,
        minimumNextMinor: nextValidBidMinor(fresh),
      };
    }
    const latest = await repo.findById(input.auctionId);
    throw auctionErrors.outbid(latest ? currentSnapshot(latest) : undefined);
  },

  async tryPlace(p: {
    auctionId: string;
    bidderId: string;
    client: ApiClient;
    amountMinor: number;
    currency: string;
    kind: BidKind;
    expectedVersion?: number;
    idempotencyKey?: string;
    lostRaces: number;
  }): Promise<{ ok: true; auction: IAuction; bid: IBid; previous: IAuction['highest'] } | { ok: false }> {
    const loaded = await repo.findById(p.auctionId);
    if (!loaded) throw notFound('auction/not-found', 'Auction not found');
    const a = await this.ensureFinalized(loaded);
    const at = now();
    const state: EffectiveState = effectiveState(a, at);
    if (state === 'ended' || state === 'cancelled') throw auctionErrors.closed(p.client);
    if (state !== 'live') throw auctionErrors.notOpen();
    if (p.currency !== a.currency) throw auctionErrors.currency(a.currency);
    if (a.highest?.bidderId === p.bidderId) throw auctionErrors.selfOutbid();

    const mobileVersioned = p.client === 'mobile' && p.expectedVersion !== undefined;
    if (mobileVersioned && a.version !== p.expectedVersion) throw auctionErrors.outbid(currentSnapshot(a));

    const floor = nextValidBidMinor(a);
    if (p.amountMinor < floor) {
      // We lost a race during this request and the price moved past the caller: that is an outbid, not a typo.
      if (p.lostRaces > 0) throw auctionErrors.outbid(currentSnapshot(a));
      throw auctionErrors.tooLow(floor, a.currency);
    }

    const closeExt = extendedCloseTime(a.closesAt, at);
    const bidId = opaqueId('bid');
    const updated = await repo.cas(
      {
        _id: a._id,
        version: a.version,
        status: { $in: ['scheduled', 'live'] },
        opensAt: { $lte: at },
        closesAt: { $gt: at },
      },
      {
        $set: {
          status: 'live',
          highest: { bidId, bidderId: p.bidderId, amountMinor: p.amountMinor, placedAt: at },
          ...(closeExt ? { closesAt: closeExt } : {}),
        },
        $inc: { version: 1, bidCount: 1, ...(closeExt ? { extensions: 1 } : {}) },
      },
    );
    if (!updated) {
      if (mobileVersioned) {
        const now2 = await repo.findById(a._id);
        throw auctionErrors.outbid(now2 ? currentSnapshot(now2) : undefined);
      }
      return { ok: false };
    }

    let bid: IBid | null = null;
    let lastErr: unknown;
    for (let i = 0; i < 3 && !bid; i++) {
      try {
        bid = await repo.insertBid({
          _id: bidId,
          auctionId: a._id,
          bidderId: p.bidderId,
          amountMinor: p.amountMinor,
          currency: a.currency,
          kind: p.kind,
          seq: updated.version,
          placedAt: at,
          idempotencyKey: p.idempotencyKey,
        });
      } catch (err) {
        lastErr = err;
      }
    }
    if (!bid) {
      throw new AppError({ status: 500, code: 'server/internal', message: lastErr instanceof Error ? lastErr.message : 'Failed to record bid', expose: false });
    }
    if (closeExt) auctionHub.extended({ auctionId: a._id, closesAt: updated.closesAt.toISOString(), version: updated.version });
    return { ok: true, auction: updated, bid, previous: a.highest };
  },

  async afterBid(auction: IAuction, bid: IBid, previous: IAuction['highest']): Promise<void> {
    auctionHub.bidPlaced({
      auctionId: auction._id,
      bidId: bid._id,
      bidderId: bid.bidderId,
      bidderLabel: bidderLabel(auction._id, bid.bidderId),
      amountMinor: bid.amountMinor,
      currency: bid.currency,
      placedAt: bid.placedAt.toISOString(),
      bidCount: auction.bidCount,
      highestMinor: bid.amountMinor,
      minimumNextMinor: nextValidBidMinor(auction),
      reserveMet: reserveMet(auction),
      version: auction.version,
      kind: bid.kind,
    });
    if (previous && previous.bidderId !== bid.bidderId) {
      auctionHub.outbid({
        auctionId: auction._id,
        auctionName: auction.name,
        outbidUserId: previous.bidderId,
        newHighestMinor: bid.amountMinor,
        yourBidMinor: previous.amountMinor,
        currency: bid.currency,
        closesAt: auction.closesAt.toISOString(),
      });
      void notifyUser(previous.bidderId, {
        event: 'auction.outbid',
        title: `You have been outbid on ${auction.name}`,
        body: `New highest bid ${(bid.amountMinor / 100).toLocaleString('en-US', { style: 'currency', currency: bid.currency })}`,
        target: { type: 'auction', id: auction._id },
        data: { auctionId: auction._id, currentBid: { amount: bid.amountMinor, currency: bid.currency } },
      });
    }
  },

  /** Proxy bidding: auto-bidders respond in minimum increments up to their ceilings. */
  async resolveAutoBids(auctionId: string): Promise<void> {
    for (let i = 0; i < MAX_AUTOBID_STEPS; i++) {
      const a = await repo.findById(auctionId);
      if (!a || effectiveState(a, now()) !== 'live') return;
      const floor = nextValidBidMinor(a);
      const [cand] = await repo.autoBidCandidates(auctionId, a.highest?.bidderId, floor);
      if (!cand) return;
      const rival = a.highest ? await repo.findAutoBid(auctionId, a.highest.bidderId) : null;
      let amount = floor;
      if (rival && rival.ceilingMinor >= floor) amount = Math.max(floor, rival.ceilingMinor + a.minimumIncrement.amountMinor);
      amount = Math.min(cand.ceilingMinor, amount);
      if (amount < floor) return;
      try {
        const res = await this.tryPlace({
          auctionId,
          bidderId: cand.userId,
          client: 'web',
          amountMinor: amount,
          currency: a.currency,
          kind: 'auto',
          lostRaces: 0,
        });
        if (res.ok) await this.afterBid(res.auction, res.bid, res.previous);
      } catch (err) {
        if (err instanceof AppError && (err.code === 'auction/bid-too-low' || err.code === 'auction/self-outbid')) continue;
        return;
      }
    }
  },

  async setAutoBid(auctionId: string, userId: string, ceilingMinor: number, currency: string, client: ApiClient) {
    const a = await this.get(auctionId);
    const st = effectiveState(a, now());
    if (st === 'ended' || st === 'cancelled') throw auctionErrors.closed(client);
    if (st !== 'live' && st !== 'upcoming') throw auctionErrors.notOpen();
    if (currency !== a.currency) throw auctionErrors.currency(a.currency);
    const floor = nextValidBidMinor(a);
    if (ceilingMinor < floor) throw auctionErrors.tooLow(floor, a.currency);
    const ab = await repo.upsertAutoBid(auctionId, userId, ceilingMinor, currency);
    await this.resolveAutoBids(auctionId);
    const fresh = (await repo.findById(auctionId)) ?? a;
    return { ceilingMinor: ab.ceilingMinor, currentMinor: fresh.highest?.amountMinor ?? fresh.startingBid.amountMinor, currency };
  },

  async clearAutoBid(auctionId: string, userId: string) {
    await this.get(auctionId);
    await repo.deactivateAutoBid(auctionId, userId);
  },

  async watch(auctionId: string, userId: string, notifyOnSimilar: boolean) {
    await this.get(auctionId);
    await repo.upsertWatch(auctionId, userId, 'watch', { notifyOnSimilar });
  },

  async setReminder(auctionId: string, userId: string, channels: string[]) {
    const a = await this.get(auctionId);
    const st = effectiveState(a, now());
    if (st === 'ended' || st === 'cancelled') throw conflict('auction/closed', 'This auction has closed.');
    const notifyAt = st === 'upcoming' ? a.opensAt : addMs(a.closesAt, -15 * MINUTE_MS);
    await repo.upsertWatch(auctionId, userId, 'reminder', { channels, notifyAt });
    return { notifyAt };
  },

  async clearReminder(auctionId: string, userId: string) {
    await this.get(auctionId);
    await repo.deleteWatch(auctionId, userId, 'reminder');
  },

  assertParticipant(userId: string | undefined): string {
    if (!userId) throw forbidden('auth/forbidden', 'Sign in required');
    return userId;
  },
};

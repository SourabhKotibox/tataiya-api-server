/**
 * Expire a user's subscription once its paid window ends.
 *
 * Two different records exist:
 * - SubscriptionPlan: a reusable catalog template (name, price, duration).
 *   Its `status` boolean means "offered for sale". It has no end date and
 *   must never be deactivated because a subscriber's 30 days ran out.
 * - Subscription: one user's purchase. `status` is 'active' | 'inactive'.
 *   `endDate` is the access deadline (start + the plan duration). When that
 *   deadline passes, the row becomes 'inactive' and the user is marked
 *   'expired' (User.subscriptionStatus already allows that value).
 *
 * Access checks call resolveLiveEntitlement so a finished window stops
 * granting playback even if the periodic sweep has not run yet.
 */

import mongoose from 'mongoose';
import { SubscriptionModel } from '../models/Subscription';
import { UserModel } from '../models/User';
import { logger } from './logger';

/** Used when a subscription row has no duration and no end date. */
export const DEFAULT_SUBSCRIPTION_DAYS = 30;

const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

export type SubscriptionLike = {
  status?: string | boolean | null;
  startDate?: Date | string | null;
  endDate?: Date | string | null;
  duration?: string | null;
  durationValue?: number | null;
  createdAt?: Date | string | null;
  plan?: string | null;
  planId?: unknown;
};

export type ExpiryDecision =
  | { action: 'keep' }
  | { action: 'backfill'; endDate: Date }
  | { action: 'expire'; endDate: Date | null };

export type UserEntitlement = {
  subscriptionPlan: 'free' | 'basic' | 'standard' | 'premium';
  subscriptionStatus: 'active' | 'inactive' | 'cancelled' | 'expired';
  subscriptionExpiry: Date | null;
  subscriptionPlanId: unknown;
};

export function parseSubscriptionDate(value: Date | string | null | undefined): Date | null {
  if (value == null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Same duration rules the purchase path uses, including the
 * "Monthly + 30" mis-save which means one month, not thirty months.
 */
export function addPlanDuration(
  start: Date,
  duration: string | null | undefined,
  durationValue: number | null | undefined
): Date {
  const end = new Date(start);
  const normalized = String(duration || '').toLowerCase();
  let value = Math.max(1, Math.trunc(Number(durationValue) || 1));

  const embedded = normalized.match(/(\d+)\s*-?\s*(day|week|month|year)/);
  if (embedded && value === 1) {
    const embeddedValue = parseInt(embedded[1], 10);
    if (embeddedValue > 1) value = embeddedValue;
  }

  if (normalized.includes('month') && value >= 28 && value <= 31 && !embedded) {
    value = 1;
  }

  if (normalized.includes('day')) {
    end.setDate(end.getDate() + value);
    return end;
  }
  if (normalized.includes('week')) {
    end.setDate(end.getDate() + value * 7);
    return end;
  }
  if (normalized.includes('year') || normalized.includes('annual')) {
    end.setFullYear(end.getFullYear() + value);
    return end;
  }

  end.setMonth(end.getMonth() + value);
  return end;
}

/** Align stored plan labels with User.subscriptionPlan values written at purchase. */
export function planKeyFromName(name?: string | null): UserEntitlement['subscriptionPlan'] {
  const n = String(name || 'free').toLowerCase().trim();
  if (!n || n === 'free' || /\bfree\b/.test(n)) return 'free';
  if (n.includes('premium') || n.includes('vip')) return 'premium';
  if (n.includes('standard')) return 'standard';
  if (n.includes('basic')) return 'basic';
  return 'standard';
}

/**
 * Deadline for a user subscription.
 * An explicit endDate wins. Otherwise start (or createdAt) plus the plan
 * duration. A row with neither duration nor end date lasts 30 days.
 * Returns null only when there is no start to measure from.
 */
export function resolveSubscriptionEnd(sub: SubscriptionLike): Date | null {
  const explicit = parseSubscriptionDate(sub.endDate);
  if (explicit) return explicit;
  const start = parseSubscriptionDate(sub.startDate) || parseSubscriptionDate(sub.createdAt);
  if (!start) return null;
  if (!String(sub.duration || '').trim()) {
    return addPlanDuration(start, 'Day', DEFAULT_SUBSCRIPTION_DAYS);
  }
  return addPlanDuration(start, sub.duration, sub.durationValue ?? 1);
}

/**
 * What to do with one subscription row.
 * Catalog plans are not rows: their status is a boolean, and anything other
 * than the string 'active' is left untouched.
 */
export function decideSubscriptionExpiry(sub: SubscriptionLike, now = new Date()): ExpiryDecision {
  if (typeof sub.status !== 'string' || sub.status.toLowerCase() !== 'active') {
    return { action: 'keep' };
  }

  const explicit = parseSubscriptionDate(sub.endDate);
  const resolved = resolveSubscriptionEnd(sub);
  if (!resolved || resolved.getTime() <= now.getTime()) {
    return { action: 'expire', endDate: resolved };
  }
  if (!explicit) return { action: 'backfill', endDate: resolved };
  return { action: 'keep' };
}

export type ClassifiedSubscription<T> = {
  subscription: T;
  action: 'keep' | 'backfill' | 'expire';
  endDate: Date | null;
};

export function pickLiveSubscription<T extends SubscriptionLike>(
  subscriptions: T[],
  now = new Date()
): {
  live: (T & { endDate: Date }) | null;
  expired: ClassifiedSubscription<T>[];
  backfilled: ClassifiedSubscription<T>[];
} {
  let live: (T & { endDate: Date }) | null = null;
  const expired: ClassifiedSubscription<T>[] = [];
  const backfilled: ClassifiedSubscription<T>[] = [];

  for (const subscription of subscriptions) {
    const decision = decideSubscriptionExpiry(subscription, now);
    if (decision.action === 'expire') {
      expired.push({ subscription, action: 'expire', endDate: decision.endDate });
      continue;
    }

    const endDate = decision.action === 'backfill'
      ? decision.endDate
      : parseSubscriptionDate(subscription.endDate);
    if (!endDate || endDate.getTime() <= now.getTime()) {
      expired.push({ subscription, action: 'expire', endDate });
      continue;
    }

    if (decision.action === 'backfill') {
      backfilled.push({ subscription, action: 'backfill', endDate });
    }

    if (!live || endDate.getTime() > live.endDate.getTime()) {
      live = { ...subscription, endDate };
    }
  }

  return { live, expired, backfilled };
}

/**
 * User fields that should be stored after the subscription rows are settled.
 * A still-running purchase wins. Otherwise a just-expired row, or a user
 * expiry that is already in the past, becomes status 'expired' and plan 'free'.
 * An admin grant with no subscription row and a future (or open) expiry stays.
 */
export function settleUserEntitlement(input: {
  user: {
    subscriptionStatus?: string | null;
    subscriptionPlan?: string | null;
    subscriptionExpiry?: Date | string | null;
    subscriptionPlanId?: unknown;
  } | null;
  live: { plan?: string | null; endDate?: Date | string | null; planId?: unknown } | null;
  expiredRow: boolean;
  expiredEnd?: Date | null;
  now?: Date;
}): UserEntitlement {
  const now = input.now ?? new Date();

  if (input.live) {
    return {
      subscriptionPlan: planKeyFromName(input.live.plan),
      subscriptionStatus: 'active',
      subscriptionExpiry: parseSubscriptionDate(input.live.endDate),
      subscriptionPlanId: input.live.planId ?? null,
    };
  }

  const status = String(input.user?.subscriptionStatus || 'inactive').toLowerCase();
  const expiry = parseSubscriptionDate(input.user?.subscriptionExpiry ?? null);
  const plan = planKeyFromName(input.user?.subscriptionPlan);

  if (status === 'cancelled') {
    return {
      subscriptionPlan: 'free',
      subscriptionStatus: 'cancelled',
      subscriptionExpiry: input.expiredEnd ?? expiry,
      subscriptionPlanId: null,
    };
  }

  const expiryPassed = !!(expiry && expiry.getTime() <= now.getTime());
  if (input.expiredRow || expiryPassed) {
    return {
      subscriptionPlan: 'free',
      subscriptionStatus: 'expired',
      subscriptionExpiry: input.expiredEnd ?? expiry,
      subscriptionPlanId: null,
    };
  }

  if (status === 'active' && plan !== 'free') {
    return {
      subscriptionPlan: plan,
      subscriptionStatus: 'active',
      subscriptionExpiry: expiry,
      subscriptionPlanId: input.user?.subscriptionPlanId ?? null,
    };
  }

  const preserved: UserEntitlement['subscriptionStatus'] =
    status === 'active' || status === 'inactive' || status === 'expired' ? status : 'inactive';

  return {
    subscriptionPlan: plan,
    subscriptionStatus: preserved,
    subscriptionExpiry: expiry,
    subscriptionPlanId: input.user?.subscriptionPlanId ?? null,
  };
}

export function entitlementGrantsAccess(entitlement: {
  subscriptionStatus?: string | null;
  subscriptionPlan?: string | null;
}): boolean {
  return entitlement.subscriptionStatus === 'active' && entitlement.subscriptionPlan !== 'free';
}

export type LiveEntitlementResult = {
  subscription: (SubscriptionLike & { endDate: Date; _id?: unknown; plan?: string; planId?: unknown }) | null;
  entitlement: UserEntitlement;
  userFound: boolean;
  expiredCount: number;
  backfilledCount: number;
  userUpdated: boolean;
};

const emptyEntitlement = (): UserEntitlement => ({
  subscriptionPlan: 'free',
  subscriptionStatus: 'inactive',
  subscriptionExpiry: null,
  subscriptionPlanId: null,
});

function sameInstant(left: Date | null, right: Date | null): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.getTime() === right.getTime();
}

function entitlementAlreadyStored(user: any, next: UserEntitlement): boolean {
  if (!user) return false;
  const storedExpiry = parseSubscriptionDate(user.subscriptionExpiry);
  const storedPlanId = user.subscriptionPlanId ? String(user.subscriptionPlanId) : null;
  const nextPlanId = next.subscriptionPlanId ? String(next.subscriptionPlanId) : null;
  return (
    String(user.subscriptionStatus || '') === next.subscriptionStatus &&
    String(user.subscriptionPlan || '') === next.subscriptionPlan &&
    sameInstant(storedExpiry, next.subscriptionExpiry) &&
    storedPlanId === nextPlanId
  );
}

/**
 * Load this user's active subscription rows, deactivate any whose window has
 * ended, and sync User.subscription* to match. Safe to call on every
 * entitlement check.
 */
export async function resolveLiveEntitlement(
  userId: string | mongoose.Types.ObjectId | null | undefined,
  now = new Date()
): Promise<LiveEntitlementResult> {
  const none: LiveEntitlementResult = {
    subscription: null,
    entitlement: emptyEntitlement(),
    userFound: false,
    expiredCount: 0,
    backfilledCount: 0,
    userUpdated: false,
  };

  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return none;
  const oid = new mongoose.Types.ObjectId(String(userId));

  const subs = await SubscriptionModel.find({ userId: oid, status: 'active' }).lean();
  const classified = pickLiveSubscription(subs, now);

  const ops: any[] = [];
  for (const item of classified.expired) {
    const $set: Record<string, unknown> = { status: 'inactive' };
    if (item.endDate && !parseSubscriptionDate(item.subscription.endDate)) {
      $set.endDate = item.endDate;
    }
    ops.push({
      updateOne: {
        filter: { _id: (item.subscription as any)._id, status: 'active' },
        update: { $set },
      },
    });
  }
  for (const item of classified.backfilled) {
    ops.push({
      updateOne: {
        filter: { _id: (item.subscription as any)._id, status: 'active' },
        update: { $set: { endDate: item.endDate } },
      },
    });
  }
  if (ops.length) {
    await SubscriptionModel.bulkWrite(ops, { ordered: false });
  }

  let expiredEnd: Date | null = null;
  for (const item of classified.expired) {
    if (item.endDate && (!expiredEnd || item.endDate.getTime() > expiredEnd.getTime())) {
      expiredEnd = item.endDate;
    }
  }

  const user = await UserModel.findById(oid)
    .select('subscriptionPlan subscriptionStatus subscriptionExpiry subscriptionPlanId')
    .lean();

  const entitlement = settleUserEntitlement({
    user,
    live: classified.live,
    expiredRow: classified.expired.length > 0,
    expiredEnd,
    now,
  });

  let userUpdated = false;
  if (user && !entitlementAlreadyStored(user, entitlement)) {
    await UserModel.findByIdAndUpdate(oid, { $set: entitlement });
    userUpdated = true;
  }

  return {
    subscription: classified.live,
    entitlement,
    userFound: !!user,
    expiredCount: classified.expired.length,
    backfilledCount: classified.backfilled.length,
    userUpdated,
  };
}

export async function findLiveSubscription(
  userId: string | mongoose.Types.ObjectId | null | undefined,
  now = new Date()
) {
  const result = await resolveLiveEntitlement(userId, now);
  return result.subscription;
}

export type ExpirySweepResult = {
  expired: number;
  backfilled: number;
  usersUpdated: number;
};

/**
 * Deactivate every user subscription whose end date (or derived 30-day /
 * plan window) has passed, and clear matching user entitlements.
 * Does not read or write SubscriptionPlan documents.
 */
export async function expireDueSubscriptions(now = new Date()): Promise<ExpirySweepResult> {
  const [dueUserIds, staleUserIds] = await Promise.all([
    SubscriptionModel.distinct('userId', {
      status: 'active',
      $or: [
        { endDate: { $lte: now } },
        { endDate: null },
        { endDate: { $exists: false } },
      ],
    }),
    UserModel.distinct('_id', {
      subscriptionStatus: 'active',
      subscriptionPlan: { $nin: ['free', '', null] },
      subscriptionExpiry: { $ne: null, $lte: now },
    }),
  ]);

  const ids = new Set<string>();
  for (const id of [...dueUserIds, ...staleUserIds]) {
    if (id) ids.add(String(id));
  }

  let expired = 0;
  let backfilled = 0;
  let usersUpdated = 0;
  for (const id of ids) {
    const result = await resolveLiveEntitlement(id, now);
    expired += result.expiredCount;
    backfilled += result.backfilledCount;
    if (result.userUpdated) usersUpdated += 1;
  }

  return { expired, backfilled, usersUpdated };
}

let sweepTimer: NodeJS.Timeout | null = null;

/** Run once at startup, then every 15 minutes. Does not hold the process open. */
export function startSubscriptionExpirySweep(intervalMs = SWEEP_INTERVAL_MS): void {
  if (sweepTimer) return;

  const run = () => {
    void expireDueSubscriptions()
      .then((result) => {
        if (result.expired || result.backfilled || result.usersUpdated) {
          logger.info(result, 'Deactivated subscriptions whose plan window has ended');
        }
      })
      .catch((err) => {
        logger.error({ err }, 'Subscription expiry sweep failed');
      });
  };

  run();
  sweepTimer = setInterval(run, intervalMs);
  sweepTimer.unref?.();
}

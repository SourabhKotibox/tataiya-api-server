/**
 * Central subscription / lock helpers for all app + web APIs.
 *
 * Source of truth for "active plan":
 * 1. Live Subscription row whose window has not ended (status stays active only until endDate)
 * 2. Fallback: User.subscription* fields (active + not expired + paid plan)
 *
 * A subscription past its end date, or past 30 days when no end date was stored,
 * does not grant access. resolveLiveEntitlement also marks that row inactive.
 * SubscriptionPlan templates are not entitlements and are never expired here.
 *
 * Playback rules:
 * - Free movie / episode -> unlocked for everyone
 * - Paid content -> isLocked until user's effective plan meets planRequired
 */

import mongoose from 'mongoose';
import { entitlementGrantsAccess, resolveLiveEntitlement } from './subscriptionExpiry';

export const PLAN_LEVELS: Record<string, number> = {
  free: 0,
  basic: 1,
  standard: 2,
  premium: 3,
  vip: 4,
};

/** Align with subscriptionController.normalizePlanKey */
export function normalizePlan(plan: unknown): string {
  const p = String(plan || 'free').toLowerCase().trim();
  if (!p || p === 'free') return 'free';
  if (p.includes('vip')) return 'vip';
  if (p.includes('premium')) return 'premium';
  if (p.includes('standard')) return 'standard';
  if (p.includes('basic')) return 'basic';
  // Named paid plans -> standard tier access
  return 'standard';
}

/** True when content requires a paid subscription to play. */
export function requiresSubscription(planRequired: unknown): boolean {
  return normalizePlan(planRequired) !== 'free';
}

/** True only for active paid plans (basic / standard / premium / vip). */
export function hasPaidSubscription(userPlan: unknown): boolean {
  return normalizePlan(userPlan) !== 'free';
}

function isExpiryValid(expiry: Date | string | null | undefined): boolean {
  if (!expiry) return true; // no expiry -> treat as still valid when status is active
  const d = new Date(expiry);
  if (Number.isNaN(d.getTime())) return true;
  return d > new Date();
}

/**
 * Sync helper from an already-loaded user document (no DB Subscription lookup).
 * Prefer resolveEffectiveUserPlan() for playback / lock decisions.
 */
export function effectiveUserPlan(user: {
  subscriptionPlan?: string | null;
  subscriptionStatus?: string | null;
  subscriptionExpiry?: Date | string | null;
} | null | undefined): string {
  if (!user) return 'free';
  const status = String(user.subscriptionStatus || '').toLowerCase();
  if (status !== 'active') return 'free';
  if (!isExpiryValid(user.subscriptionExpiry)) return 'free';
  const plan = normalizePlan(user.subscriptionPlan);
  return plan === 'free' ? 'free' : plan;
}

/**
 * Resolve the user's REAL active plan from Subscription collection,
 * then fall back to User fields. Heals stale User.subscription* when live sub exists.
 */
export async function resolveEffectiveUserPlan(
  userId: string | mongoose.Types.ObjectId | null | undefined
): Promise<string> {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return 'free';

  const { subscription, entitlement } = await resolveLiveEntitlement(userId);
  if (subscription && entitlementGrantsAccess(entitlement)) {
    const planKey = normalizePlan(subscription.plan);
    if (planKey === 'free') return 'free';
    return subscription.plan || planKey;
  }
  if (entitlementGrantsAccess(entitlement)) return entitlement.subscriptionPlan;
  return 'free';
}

/**
 * Content lock flag for movies and episodes.
 * - Free content -> false
 * - Paid content -> true unless effective plan meets or exceeds planRequired
 */
export function isContentLocked(
  planRequired: unknown,
  userPlan: unknown
): boolean {
  const required = normalizePlan(planRequired);
  if (required === 'free') return false;

  const user = normalizePlan(userPlan);
  if (user === 'free') return true;

  return (PLAN_LEVELS[user] ?? 0) < (PLAN_LEVELS[required] ?? 0);
}

/** Quality-option lock - same hierarchy as content. */
export function isQualityLocked(
  qualityRequiresPlan: unknown,
  userPlan: unknown
): boolean {
  return isContentLocked(qualityRequiresPlan, userPlan);
}

/** Play allowed only when content is not locked. */
export function canAccessContent(
  planRequired: unknown,
  userPlan: unknown
): boolean {
  return !isContentLocked(planRequired, userPlan);
}

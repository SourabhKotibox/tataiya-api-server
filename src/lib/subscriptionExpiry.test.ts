import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SUBSCRIPTION_DAYS,
  addPlanDuration,
  decideSubscriptionExpiry,
  entitlementGrantsAccess,
  pickLiveSubscription,
  planKeyFromName,
  resolveSubscriptionEnd,
  settleUserEntitlement,
} from './subscriptionExpiry';

const at = (year: number, monthIndex: number, day: number, hours = 10) =>
  new Date(year, monthIndex, day, hours, 0, 0, 0);

test('a 30-day subscription stays active until the window completes, then expires', () => {
  const start = at(2026, 0, 1);
  const end = addPlanDuration(start, 'Day', 30);
  assert.equal(end.getTime() - start.getTime(), 30 * 24 * 60 * 60 * 1000);

  const subscription = {
    status: 'active' as const,
    plan: 'Basic',
    startDate: start,
    endDate: end,
    duration: 'Day',
    durationValue: 30,
  };

  assert.equal(decideSubscriptionExpiry(subscription, new Date(end.getTime() - 1)).action, 'keep');

  const finished = decideSubscriptionExpiry(subscription, end);
  assert.equal(finished.action, 'expire');
  if (finished.action === 'expire') assert.equal(finished.endDate?.getTime(), end.getTime());

  const user = settleUserEntitlement({
    user: { subscriptionStatus: 'active', subscriptionPlan: 'basic', subscriptionExpiry: end },
    live: null,
    expiredRow: true,
    expiredEnd: end,
    now: end,
  });
  assert.equal(user.subscriptionStatus, 'expired');
  assert.equal(user.subscriptionPlan, 'free');
  assert.equal(user.subscriptionPlanId, null);
  assert.equal(entitlementGrantsAccess(user), false);
});

test('a subscription stored without an end date deactivates 30 days after it starts', () => {
  const start = at(2026, 3, 2);
  const subscription = { status: 'active' as const, plan: 'Basic', startDate: start };
  const deadline = addPlanDuration(start, 'Day', DEFAULT_SUBSCRIPTION_DAYS);

  const stillOpen = decideSubscriptionExpiry(subscription, new Date(deadline.getTime() - 1));
  assert.equal(stillOpen.action, 'backfill');
  if (stillOpen.action === 'backfill') assert.equal(stillOpen.endDate.getTime(), deadline.getTime());

  const { live, expired } = pickLiveSubscription([subscription], deadline);
  assert.equal(live, null);
  assert.equal(expired.length, 1);
  assert.equal(expired[0].endDate?.getTime(), deadline.getTime());

  const user = settleUserEntitlement({
    user: { subscriptionStatus: 'active', subscriptionPlan: 'basic', subscriptionExpiry: null },
    live: null,
    expiredRow: true,
    expiredEnd: expired[0].endDate,
    now: deadline,
  });
  assert.equal(user.subscriptionStatus, 'expired');
  assert.equal(user.subscriptionPlan, 'free');
  assert.ok(user.subscriptionExpiry);
  assert.ok(user.subscriptionExpiry!.getTime() <= deadline.getTime());
});

test('an active row with no dates at all does not stay entitled forever', () => {
  const decision = decideSubscriptionExpiry({ status: 'active', plan: 'Basic' }, at(2026, 5, 1));
  assert.equal(decision.action, 'expire');
  const user = settleUserEntitlement({
    user: { subscriptionStatus: 'active', subscriptionPlan: 'premium', subscriptionExpiry: null },
    live: null,
    expiredRow: true,
    now: at(2026, 5, 1),
  });
  assert.equal(user.subscriptionStatus, 'expired');
  assert.equal(user.subscriptionPlan, 'free');
  assert.equal(entitlementGrantsAccess(user), false);
});

test('a longer configured plan is not cut off at 30 days', () => {
  const start = at(2026, 0, 1);
  const end = addPlanDuration(start, 'Months', 3);
  const subscription = {
    status: 'active' as const,
    plan: 'Standard',
    startDate: start,
    endDate: end,
    duration: 'Months',
    durationValue: 3,
  };

  assert.equal(decideSubscriptionExpiry(subscription, addPlanDuration(start, 'Day', 30)).action, 'keep');
  assert.equal(decideSubscriptionExpiry(subscription, new Date(end.getTime() - 1)).action, 'keep');
  assert.equal(decideSubscriptionExpiry(subscription, end).action, 'expire');

  const stillLive = settleUserEntitlement({
    user: { subscriptionStatus: 'active', subscriptionPlan: 'standard', subscriptionExpiry: end },
    live: subscription,
    expiredRow: false,
    now: addPlanDuration(start, 'Day', 30),
  });
  assert.equal(stillLive.subscriptionStatus, 'active');
  assert.equal(stillLive.subscriptionPlan, 'standard');
  assert.equal(entitlementGrantsAccess(stillLive), true);
});

test('monthly durationValue 30 is one month when the end date was never stored', () => {
  const start = at(2026, 0, 15);
  const resolved = resolveSubscriptionEnd({
    status: 'active',
    startDate: start,
    duration: 'Month',
    durationValue: 30,
  });
  assert.equal(resolved?.getTime(), addPlanDuration(start, 'Month', 1).getTime());
  const afterThirtyDays = addPlanDuration(start, 'Day', 30);
  assert.equal(
    decideSubscriptionExpiry(
      { status: 'active', startDate: start, duration: 'Month', durationValue: 30 },
      afterThirtyDays
    ).action,
    'backfill'
  );
});

test('an older finished subscription does not deactivate a newer active one', () => {
  const firstStart = at(2026, 0, 1);
  const firstEnd = addPlanDuration(firstStart, 'Day', 30);
  const secondEnd = addPlanDuration(firstEnd, 'Month', 1);
  const now = new Date(firstEnd.getTime() + 60 * 1000);

  const { live, expired } = pickLiveSubscription(
    [
      { status: 'active', plan: 'Basic', startDate: firstStart, endDate: firstEnd, duration: 'Day', durationValue: 30 },
      { status: 'active', plan: 'Standard', startDate: firstEnd, endDate: secondEnd, duration: 'Month', durationValue: 1 },
    ],
    now
  );

  assert.equal(expired.length, 1);
  assert.equal(live?.plan, 'Standard');
  const user = settleUserEntitlement({
    user: { subscriptionStatus: 'active', subscriptionPlan: 'basic', subscriptionExpiry: firstEnd },
    live,
    expiredRow: false,
    now,
  });
  assert.equal(user.subscriptionStatus, 'active');
  assert.equal(user.subscriptionPlan, 'standard');
  assert.equal(user.subscriptionExpiry?.getTime(), secondEnd.getTime());
  assert.equal(entitlementGrantsAccess(user), true);
});

test('a passed user expiry is marked expired even without a new row write', () => {
  const expiry = at(2026, 0, 31);
  const user = settleUserEntitlement({
    user: { subscriptionStatus: 'active', subscriptionPlan: 'basic', subscriptionExpiry: expiry },
    live: null,
    expiredRow: false,
    now: at(2026, 1, 1),
  });
  assert.equal(user.subscriptionStatus, 'expired');
  assert.equal(user.subscriptionPlan, 'free');
});

test('an admin grant with no subscription row is left active', () => {
  const expiry = at(2026, 5, 1);
  const user = settleUserEntitlement({
    user: { subscriptionStatus: 'active', subscriptionPlan: 'premium', subscriptionExpiry: expiry, subscriptionPlanId: 'plan-1' },
    live: null,
    expiredRow: false,
    now: at(2026, 1, 1),
  });
  assert.equal(user.subscriptionStatus, 'active');
  assert.equal(user.subscriptionPlan, 'premium');
  assert.equal(user.subscriptionPlanId, 'plan-1');
  assert.equal(entitlementGrantsAccess(user), true);
});

test('a cancelled user is not relabeled when an old row is past its end date', () => {
  const end = at(2026, 0, 31);
  const user = settleUserEntitlement({
    user: { subscriptionStatus: 'cancelled', subscriptionPlan: 'basic', subscriptionExpiry: end },
    live: null,
    expiredRow: true,
    expiredEnd: end,
    now: at(2026, 2, 1),
  });
  assert.equal(user.subscriptionStatus, 'cancelled');
  assert.equal(user.subscriptionPlan, 'free');
});

test('inactive subscription rows and reusable plan templates are not expired again', () => {
  const end = at(2025, 0, 1);
  assert.equal(
    decideSubscriptionExpiry({ status: 'inactive', startDate: at(2024, 11, 1), endDate: end }, at(2026, 0, 1)).action,
    'keep'
  );

  // SubscriptionPlan.status is a boolean ("for sale"), not an entitlement window.
  const planTemplate = { status: true, duration: 'Month', durationValue: 1, name: 'Basic' };
  assert.equal(decideSubscriptionExpiry(planTemplate, at(2026, 0, 1)).action, 'keep');
  assert.equal(planKeyFromName('Basic'), 'basic');
  assert.equal(planKeyFromName('VIP'), 'premium');
});

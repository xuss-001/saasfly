import type Stripe from "stripe";

import { db, SubscriptionPlan } from "@saasfly/db";

import { stripe } from ".";
import { getSubscriptionPlan } from "./plans";

const ACTIVE_STATUSES: Stripe.Subscription.Status[] = ["active", "trialing"];

function isSubscriptionActive(subscription: Stripe.Subscription): boolean {
  return ACTIVE_STATUSES.includes(subscription.status);
}

async function ensureCustomer(userId: string): Promise<{ id: number }> {
  await db
    .insertInto("Customer")
    .values({
      authUserId: userId,
      plan: SubscriptionPlan.FREE,
    })
    .onConflict((oc) => oc.column("authUserId").doNothing())
    .execute();

  const customer = await db
    .selectFrom("Customer")
    .select(["id"])
    .where("authUserId", "=", userId)
    .executeTakeFirst();

  if (!customer) {
    throw new Error(`Failed to ensure customer for userId: ${userId}`);
  }
  return customer;
}

async function activateSubscription(
  subscription: Stripe.Subscription,
): Promise<void> {
  const stripeCustomerId =
    typeof subscription.customer === "string"
      ? subscription.customer
      : subscription.customer.id;

  const { userId } = subscription.metadata;
  if (!userId) {
    console.log("Subscription has no userId in metadata, skipping activate");
    return;
  }

  const priceId = subscription.items.data[0]?.price.id;
  const plan = getSubscriptionPlan(priceId);

  if (!plan) {
    console.warn(
      `Unknown priceId: ${priceId}, updating subscription metadata without plan change`,
    );
    const customer = await ensureCustomer(userId);
    await db
      .updateTable("Customer")
      .where("id", "=", customer.id)
      .set({
        stripeCustomerId,
        stripeSubscriptionId: subscription.id,
        stripePriceId: priceId ?? null,
        stripeCurrentPeriodEnd: new Date(
          subscription.current_period_end * 1000,
        ),
      })
      .execute();
    return;
  }

  const customer = await ensureCustomer(userId);
  await db
    .updateTable("Customer")
    .where("id", "=", customer.id)
    .set({
      stripeCustomerId,
      stripeSubscriptionId: subscription.id,
      stripePriceId: priceId ?? null,
      stripeCurrentPeriodEnd: new Date(
        subscription.current_period_end * 1000,
      ),
      plan,
    })
    .execute();
}

async function deactivateSubscription(
  subscription: Stripe.Subscription,
): Promise<void> {
  const { userId } = subscription.metadata;
  if (!userId) {
    console.log("Subscription has no userId in metadata, skipping deactivate");
    return;
  }

  const customer = await db
    .selectFrom("Customer")
    .select(["id"])
    .where("authUserId", "=", userId)
    .executeTakeFirst();

  if (!customer) {
    return;
  }

  await db
    .updateTable("Customer")
    .where("id", "=", customer.id)
    .set({
      plan: SubscriptionPlan.FREE,
      stripeSubscriptionId: null,
      stripePriceId: null,
      stripeCurrentPeriodEnd: null,
    })
    .execute();
}

export async function handleEvent(event: Stripe.DiscriminatedEvent) {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (!session.subscription) {
        console.log("Checkout session has no subscription, skipping");
        break;
      }
      const subscription = await stripe.subscriptions.retrieve(
        session.subscription as string,
      );
      await activateSubscription(subscription);
      console.log("✅ checkout.session.completed processed");
      break;
    }

    case "invoice.payment_succeeded": {
      const invoice = event.data.object as Stripe.Invoice;
      if (!invoice.subscription) {
        console.log("Invoice has no subscription, skipping");
        break;
      }
      const subscription = await stripe.subscriptions.retrieve(
        invoice.subscription as string,
      );
      await activateSubscription(subscription);
      console.log("✅ invoice.payment_succeeded processed");
      break;
    }

    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      const subscription = event.data.object as Stripe.Subscription;
      if (isSubscriptionActive(subscription)) {
        await activateSubscription(subscription);
      } else {
        await deactivateSubscription(subscription);
      }
      console.log(`✅ ${event.type} processed`);
      break;
    }

    case "customer.subscription.deleted": {
      const subscription = event.data.object as Stripe.Subscription;
      await deactivateSubscription(subscription);
      console.log("✅ customer.subscription.deleted processed");
      break;
    }

    default:
      console.log(`ℹ️  Unhandled Stripe event type: ${event.type}`);
  }
}

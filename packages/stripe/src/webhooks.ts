import type Stripe from "stripe";

import { db, SubscriptionPlan } from "@saasfly/db";

import { stripe } from ".";
import { getSubscriptionPlan } from "./plans";

const ACTIVE_STATUSES: Stripe.Subscription.Status[] = ["active", "trialing"];

function isSubscriptionActive(subscription: Stripe.Subscription): boolean {
  return ACTIVE_STATUSES.includes(subscription.status);
}

async function upsertCustomer(userId: string): Promise<{ id: number }> {
  const existing = await db
    .selectFrom("Customer")
    .select(["id"])
    .where("authUserId", "=", userId)
    .executeTakeFirst();

  if (existing) {
    return existing;
  }

  const result = await db
    .insertInto("Customer")
    .values({
      authUserId: userId,
      plan: SubscriptionPlan.FREE,
    })
    .executeTakeFirst();

  return { id: Number(result.insertId) };
}

async function activateSubscription(
  subscription: Stripe.Subscription,
): Promise<void> {
  const customerId =
    typeof subscription.customer === "string"
      ? subscription.customer
      : subscription.customer.id;

  const { userId } = subscription.metadata;
  if (!userId) {
    console.log("Subscription has no userId in metadata, skipping activate");
    return;
  }

  const customer = await upsertCustomer(userId);

  const priceId = subscription.items.data[0]?.price.id;
  const plan = getSubscriptionPlan(priceId);

  await db
    .updateTable("Customer")
    .where("id", "=", customer.id)
    .set({
      stripeCustomerId: customerId,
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
    console.log(
      `Customer not found for userId: ${userId}, skipping deactivate`,
    );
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

async function handleSubscriptionChange(
  subscription: Stripe.Subscription,
): Promise<void> {
  if (isSubscriptionActive(subscription)) {
    await activateSubscription(subscription);
  } else {
    await deactivateSubscription(subscription);
  }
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
      await handleSubscriptionChange(subscription);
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
      await handleSubscriptionChange(subscription);
      console.log("✅ invoice.payment_succeeded processed");
      break;
    }

    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      const subscription = event.data.object as Stripe.Subscription;
      await handleSubscriptionChange(subscription);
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

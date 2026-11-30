import { Router } from "express";
import Stripe from "stripe";
import { ObjectId } from "mongodb";

import { db } from "../lib/db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";

const router = Router();

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

const transactions = db.collection("transactions");
const users = db.collection("users");

const PREMIUM_PRICE = 29;
const PREMIUM_CURRENCY = "usd";
const PREMIUM_PLAN = "premium";

function buildUserFilter(userId) {
  const strId = String(userId);
  return ObjectId.isValid(strId)
    ? { $or: [{ _id: new ObjectId(strId) }, { id: strId }] }
    : { id: strId };
}

async function findUserById(userId) {
  const strId = String(userId);

  if (ObjectId.isValid(strId)) {
    return (
      (await users.findOne({ _id: new ObjectId(strId) })) ||
      (await users.findOne({ id: strId }))
    );
  }

  return users.findOne({ id: strId });
}

/** A session only unlocks premium when Stripe says the money is captured. */ 
function isPaidCheckoutSession(session) {
  return session?.mode === "payment" && session?.payment_status === "paid";
}

/**
 * Idempotently records the payment and flips the account to premium.
 *
 * Called by both the webhook (production source of truth) and the redirect
 * confirmation endpoint (covers local development, where Stripe cannot reach
 * `localhost`). The unique `transactions.stripeSessionId` index plus the
 * upsert makes duplicate calls safe.
 */
export async function fulfillSubscriptionSession(session) {
  if (!session?.id) {
    return { ok: false, reason: "missing_session" };
  }

  if (!isPaidCheckoutSession(session)) {
    return { ok: false, reason: "not_paid" };
  }

  const userId = session.metadata?.userId;
  const plan = session.metadata?.plan || PREMIUM_PLAN;

  if (!userId) {
    return { ok: false, reason: "missing_user_id" };
  }

  if (plan !== PREMIUM_PLAN) {
    return { ok: false, reason: "invalid_plan" };
  }

  const userDoc = await findUserById(userId);
  if (!userDoc) {
    return { ok: false, reason: "user_not_found" };
  }

  const amount =
    typeof session.amount_total === "number"
      ? session.amount_total / 100
      : PREMIUM_PRICE;
  const currency = (session.currency || PREMIUM_CURRENCY).toUpperCase();
  const now = new Date();

  let inserted = false;

  try {
    const result = await transactions.updateOne(
      { stripeSessionId: session.id },
      {
        $setOnInsert: {
          vendorId: String(userId),
          vendorName: userDoc.businessName || userDoc.name || "",
          vendorEmail: userDoc.email || session.customer_email || "",
          type: "subscription",
          plan,
          amount,
          currency,
          status: "completed",
          stripeSessionId: session.id,
          createdAt: now,
        },
      },
      { upsert: true }
    );

    inserted = result.upsertedCount === 1;
  } catch (error) {
    // Two concurrent deliveries can race on the unique index. The first one
    // already wrote the row, so the upgrade below is still correct.
    if (error?.code !== 11000) {
      throw error;
    }
  }

  await users.updateOne(buildUserFilter(userId), {
    $set: { subscriptionPlan: plan, updatedAt: now },
  });

  return { ok: true, plan, inserted };
}

// 1. Create a Stripe Checkout session for the signed-in vendor.
router.post(
  "/create-checkout-session",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      if (!stripe) {
        return res
          .status(500)
          .json({ message: "STRIPE_SECRET_KEY is not configured." });
      }

      if (req.user.subscriptionPlan === PREMIUM_PLAN) {
        return res
          .status(409)
          .json({ message: "Account is already on the premium plan." });
      }

      const clientUrl = (
        process.env.CLIENT_URL || "http://localhost:3000"
      ).replace(/\/+$/, "");

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        ...(req.user.email ? { customer_email: req.user.email } : {}),
        client_reference_id: String(req.user.id),
        line_items: [
          {
            price_data: {
              currency: PREMIUM_CURRENCY,
              product_data: {
                name: "WedPlan Vendor Premium Plan",
                description: "Unlimited active services on WedPlan",
              },
              unit_amount: PREMIUM_PRICE * 100,
            },
            quantity: 1,
          },
        ],
        metadata: {
          userId: String(req.user.id),
          plan: PREMIUM_PLAN,
        },
        payment_intent_data: {
          metadata: {
            userId: String(req.user.id),
            plan: PREMIUM_PLAN,
          },
        },
        success_url: `${clientUrl}/dashboard/subscription?payment=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl}/dashboard/subscription?payment=cancelled`,
      });

      return res.status(200).json({ url: session.url, sessionId: session.id });
    } catch (error) {
      console.error("Create checkout session error:", error);
      return res.status(500).json({
        message: error?.message || "Failed to create checkout session.",
      });
    }
  }
);

// 2. Confirm the session after Stripe redirects back to the app.
//
// This is the local-development fallback for the webhook. Ownership is checked
// before payment state so another vendor cannot probe someone else's session.
router.post(
  "/confirm-checkout-session",
  requireAuth,
  requireRole("vendor"),
  async (req, res) => {
    try {
      if (!stripe) {
        return res
          .status(500)
          .json({ message: "STRIPE_SECRET_KEY is not configured." });
      }

      const { sessionId } = req.body || {};

      if (!sessionId || typeof sessionId !== "string") {
        return res.status(400).json({ message: "sessionId is required." });
      }

      let session;
      try {
        session = await stripe.checkout.sessions.retrieve(sessionId);
      } catch (error) {
        if (error?.code === "resource_missing") {
          return res
            .status(404)
            .json({ message: "Checkout session not found." });
        }
        throw error;
      }

      const metadataUserId = session.metadata?.userId;
      const currentUserId = String(req.user.id);

      if (!metadataUserId || metadataUserId !== currentUserId) {
        return res
          .status(403)
          .json({ message: "This checkout session belongs to another user." });
      }

      if (!isPaidCheckoutSession(session)) {
        return res
          .status(400)
          .json({ message: "Payment has not been completed yet." });
      }

      const result = await fulfillSubscriptionSession(session);

      if (!result.ok) {
        return res.status(400).json({
          message: "Payment could not be applied to this account.",
          reason: result.reason,
        });
      }

      return res.status(200).json({
        ok: true,
        subscriptionPlan: result.plan,
      });
    } catch (error) {
      console.error("Confirm checkout session error:", error);
      return res
        .status(500)
        .json({ message: "Failed to confirm checkout session." });
    }
  }
);

// 3. Stripe webhook (registered before express.json() in index.js).
export async function handleStripeWebhook(req, res) {
  const signature = req.headers["stripe-signature"];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripe || !webhookSecret) {
    console.error("Stripe webhook is not configured.");
    return res.status(500).json({ message: "Stripe webhook is not configured." });
  }

  if (!signature) {
    return res.status(400).json({ message: "Missing Stripe signature." });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      webhookSecret
    );
  } catch (error) {
    console.error("Webhook signature verification failed:", error.message);
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }

  try {
    if (
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded"
    ) {
      const result = await fulfillSubscriptionSession(event.data.object);

      if (!result.ok) {
        // Acknowledge the event so Stripe stops retrying; the redirect
        // confirmation or a later paid event will still upgrade the account.
        console.warn(
          `Stripe session ${event.data.object?.id} not fulfilled:`,
          result.reason
        );
      }
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    console.error("Webhook processing error:", error);
    return res.status(500).json({ message: "Webhook processing failed." });
  }
}

export default router;

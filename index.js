import express from "express";
import cors from "cors";
import "dotenv/config";
import { MongoClient } from "mongodb";
import { toNodeHandler } from "better-auth/node";

import { auth } from "./auth.js";
import { requireAuth } from "./middleware/auth.js";
import { signUserJwt } from "./lib/jwt.js";

import serviceRoutes from "./routes/serviceRoutes.js";
import bookingRoutes from "./routes/bookingRoutes.js";
import dashboardRoutes from "./routes/dashboardRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import transactionRoutes from "./routes/transactionRoutes.js";
import paymentRoutes, { handleStripeWebhook } from "./routes/paymentRoutes.js";
import publicRoutes from "./routes/publicRoutes.js";

const app = express();
const port = process.env.PORT || 5000;
const clientURL = (
  process.env.CLIENT_URL ||
  process.env.BETTER_AUTH_PUBLIC_URL ||
  "http://localhost:3000"
).replace(/\/+$/, "");

app.use(
  cors({
    origin: clientURL,
    credentials: true,
  })
);

// App-specific auth helpers. They must be registered BEFORE the Better Auth
// catch-all below, otherwise `/api/auth/*` swallows `/api/auth/me` and
// `/api/auth/jwt`. 
app.get("/api/auth/jwt", requireAuth, (req, res) => {
  const token = signUserJwt(req.user);

  return res.status(200).json({
    token,
    user: {
      id: req.user.id,
      email: req.user.email,
      name: req.user.name,
      role: req.user.role,
      subscriptionPlan: req.user.subscriptionPlan || "free",
    },
  });
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  return res.status(200).json({
    user: req.user,
    authType: req.authType,
  });
});

// Better Auth routes (stay above express.json() so it can read raw bodies).
app.all(/^\/api\/auth\/.*/, toNodeHandler(auth));

// Stripe webhook needs the raw body, so it must also precede express.json().
app.post(
  "/api/payments/webhook",
  express.raw({ type: "application/json" }),
  handleStripeWebhook
);

app.use(express.json({ limit: "2mb" }));

app.get("/", (req, res) => {
  res.send("WedPlan server is running perfectly!");
});

const client = new MongoClient(process.env.MONGODB_URI);

/**
 * Indexes for the queries the API actually runs. `createIndex` is idempotent,
 * so this is safe on every boot.
 */
async function ensureIndexes(database) {
  const definitions = [
    ["users", { email: 1 }, { unique: true }],
    ["sessions", { userId: 1 }, {}],
    ["services", { status: 1, createdAt: -1 }, {}],
    ["services", { vendorId: 1, status: 1 }, {}],
    ["bookings", { customerId: 1, status: 1 }, {}],
    ["bookings", { vendorId: 1, status: 1 }, {}],
    ["transactions", { vendorId: 1, createdAt: -1 }, {}],
    [
      "transactions",
      { stripeSessionId: 1 },
      { unique: true, partialFilterExpression: { stripeSessionId: { $type: "string" } }, name: "transactions_stripe_session_uidx" },
    ],
  ];

  await Promise.all(
    definitions.map(async ([collection, keys, options]) => {
      try {
        await database.collection(collection).createIndex(keys, options);
      } catch (error) {
        // A failed index (for example duplicate emails in legacy data) must not
        // stop the API from booting.
        console.warn(`Index on ${collection} skipped:`, error?.message || error);
      }
    })
  );
}

async function run() {
  try {
    await client.connect();
    console.log("Successfully connected to MongoDB!");

    const database = client.db("wedplan");
    app.locals.db = database;

    await ensureIndexes(database);

    app.use("/api/services", serviceRoutes);
    app.use("/api/bookings", bookingRoutes);
    app.use("/api/dashboard", dashboardRoutes);
    app.use("/api/admin", adminRoutes);
    app.use("/api/transactions", transactionRoutes);
    app.use("/api/payments", paymentRoutes);
    app.use("/api/public", publicRoutes);

    app.use("/api", (req, res) => {
      res.status(404).json({ error: `No API route for ${req.method} ${req.originalUrl}` });
    });

    // Central error handler: never leak stack traces to the client.
    app.use((error, req, res, next) => {
      console.error("Unhandled API error:", error);

      if (res.headersSent) {
        return next(error);
      }

      return res
        .status(error?.status || 500)
        .json({ error: error?.message || "Internal server error." });
    });

    app.listen(port, () => {
      console.log(`WedPlan server is running on port ${port}`);
    });
  } catch (err) {
    console.error("Server startup failed:", err);
    process.exitCode = 1;
  }
}

run();

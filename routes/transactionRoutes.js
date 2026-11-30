import { Router } from "express";

import { db } from "../lib/db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";

const router = Router();
const transactions = db.collection("transactions");

export const PREMIUM_PRICE = 29;
export const PREMIUM_CURRENCY = "USD";

function serializeTransaction(document) {
  const { _id, ...rest } = document;

  return {
    id: _id.toString(),
    ...rest,
  };
}

/* -------------------------------------------------------------------------- */
/*  GET /api/transactions/me - the signed-in vendor's billing history          */
/* -------------------------------------------------------------------------- */

router.get("/me", requireAuth, requireRole("vendor"), async (req, res) => {
  const documents = await transactions
    .find({ vendorId: String(req.user.id) })
    .sort({ createdAt: -1 })
    .toArray();

  return res.json({
    transactions: documents.map(serializeTransaction),
    total: documents.length,
  });
});

/* -------------------------------------------------------------------------- */
/* GET /api/transactions - platform revenue (admin only)                      */
/* -------------------------------------------------------------------------- */

router.get("/", requireAuth, requireRole("admin"), async (req, res) => {
  const documents = await transactions
    .find({})
    .sort({ createdAt: -1 })
    .limit(500)
    .toArray();

  const revenue = documents
    .filter((document) => document.status === "completed")
    .reduce((sum, document) => sum + (document.amount ?? 0), 0);

  return res.json({
    transactions: documents.map(serializeTransaction),
    total: documents.length,
    revenue,
    currency: PREMIUM_CURRENCY,
  });
});

export default router;

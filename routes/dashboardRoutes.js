import express from "express";
import { ObjectId } from "mongodb";

import { requireAuth, requireRole } from "../middleware/auth.js";

const router = express.Router();

function ownerFilter(field, value) {
  const id = String(value ?? "");
  const clauses = [{ [field]: id }];

  if (ObjectId.isValid(id)) {
    clauses.push({ [field]: new ObjectId(id) });
  }

  return { $or: clauses };
} 

// GET /api/dashboard/vendor-stats - live numbers for the vendor overview.
router.get(
  "/vendor-stats",
  requireAuth,
  requireRole(["vendor"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const vendorServices = ownerFilter("vendorId", req.user.id);
      const vendorBookings = ownerFilter("vendorId", req.user.id);

      const [
        totalServices,
        activeServices,
        pendingServices,
        pendingBookings,
        acceptedBookings,
        totalBookings,
      ] = await Promise.all([
        db.collection("services").countDocuments(vendorServices),
        db
          .collection("services")
          .countDocuments({ ...vendorServices, status: "approved" }),
        db
          .collection("services")
          .countDocuments({ ...vendorServices, status: "pending" }),
        db
          .collection("bookings")
          .countDocuments({ ...vendorBookings, status: "pending" }),
        db
          .collection("bookings")
          .countDocuments({ ...vendorBookings, status: "accepted" }),
        db.collection("bookings").countDocuments(vendorBookings),
      ]);

      return res.json({
        totalServices,
        activeServices,
        pendingServices,
        pendingBookings,
        acceptedBookings,
        totalBookings,
        subscriptionPlan: req.user.subscriptionPlan || "free",
        activeServiceLimit: req.user.subscriptionPlan === "premium" ? null : 3,
      });
    } catch (error) {
      console.error("Vendor stats error:", error);
      return res.status(500).json({ error: "Could not load vendor stats." });
    }
  }
);

// GET /api/dashboard/customer-stats - live numbers for the customer overview.
router.get(
  "/customer-stats",
  requireAuth,
  requireRole(["customer"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const customerBookings = ownerFilter("customerId", req.user.id);

      const [totalBookings, pendingBookings, acceptedBookings] =
        await Promise.all([
          db.collection("bookings").countDocuments(customerBookings),
          db
            .collection("bookings")
            .countDocuments({ ...customerBookings, status: "pending" }),
          db
            .collection("bookings")
            .countDocuments({ ...customerBookings, status: "accepted" }),
        ]);

      return res.json({
        totalBookings,
        pendingBookings,
        acceptedBookings,
      });
    } catch (error) {
      console.error("Customer stats error:", error);
      return res.status(500).json({ error: "Could not load customer stats." });
    }
  }
);

// GET /api/dashboard/admin-stats - platform-wide numbers for admins.
router.get(
  "/admin-stats",
  requireAuth,
  requireRole(["admin"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;

      const [
        totalUsers,
        totalVendors,
        totalServices,
        pendingServices,
        totalBookings,
        totalTransactions,
        revenueResult,
      ] = await Promise.all([
        db.collection("users").countDocuments({}),
        db.collection("users").countDocuments({ role: "vendor" }),
        db.collection("services").countDocuments({}),
        db.collection("services").countDocuments({ status: "pending" }),
        db.collection("bookings").countDocuments({}),
        db.collection("transactions").countDocuments({}),
        db
          .collection("transactions")
          .aggregate([
            { $match: { status: "completed" } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
          ])
          .toArray(),
      ]);

      return res.json({
        totalUsers,
        totalVendors,
        totalServices,
        pendingServices,
        totalBookings,
        totalTransactions,
        revenue: revenueResult[0]?.total ?? 0,
      });
    } catch (error) {
      console.error("Admin stats error:", error);
      return res.status(500).json({ error: "Could not load admin stats." });
    }
  }
);

export default router;

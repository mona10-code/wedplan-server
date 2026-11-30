import { Router } from "express";

const router = Router();

/**
 * GET /api/public/stats 
 *
 * Real marketplace numbers for the landing page. Only aggregate counts are
 * exposed so no private account data leaves the API.
 */
router.get("/stats", async (req, res) => {
  try {
    const db = req.app.locals.db;

    const [serviceCount, vendors, plans] = await Promise.all([
      db.collection("services").countDocuments({ status: "approved" }),
      db
        .collection("services")
        .distinct("vendorId", { status: "approved" }),
      db.collection("bookings").countDocuments({ status: "accepted" }),
    ]);

    return res.json({
      vendors: vendors.filter(Boolean).length,
      services: serviceCount,
      eventsPlanned: plans,
    });
  } catch (error) {
    console.error("Public stats error:", error);
    return res.status(500).json({ error: "Could not load platform stats." });
  }
});

export default router;

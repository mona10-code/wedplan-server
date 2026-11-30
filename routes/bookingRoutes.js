import express from "express";
import { ObjectId } from "mongodb";

import { requireAuth, requireRole } from "../middleware/auth.js";

const router = express.Router();

const BOOKING_STATUSES = ["pending", "accepted", "rejected", "cancelled"];
const VENDOR_TRANSITIONS = ["accepted", "rejected"];
const CUSTOMER_TRANSITIONS = ["cancelled"];

function toObjectId(value) {
  const id = String(value ?? "");
  return ObjectId.isValid(id) ? new ObjectId(id) : null;
}

/** 
 * Bookings are written with string ids, but older documents stored ObjectId
 * values. Match both shapes to keep history visible after the migration.
 */
function ownerFilter(field, value) {
  const id = String(value ?? "");
  const clauses = [{ [field]: id }];
  const objectId = toObjectId(id);

  if (objectId) {
    clauses.push({ [field]: objectId });
  }

  return { $or: clauses };
}

function serializeBooking(booking) {
  return {
    ...booking,
    _id: booking._id?.toString?.() ?? booking._id,
    serviceId: booking.serviceId?.toString?.() ?? booking.serviceId,
    vendorId: booking.vendorId?.toString?.() ?? booking.vendorId,
    customerId: booking.customerId?.toString?.() ?? booking.customerId,
  };
}

/**
 * Old bookings only contain ids. Fill in the service snapshot so the tables can
 * always show what was booked.
 */
async function withServiceSnapshots(db, bookings) {
  const missing = bookings.filter(
    (booking) => !booking.serviceTitle && booking.serviceId
  );

  if (missing.length === 0) {
    return bookings;
  }

  const ids = [
    ...new Set(
      missing
        .map((booking) => toObjectId(booking.serviceId))
        .filter(Boolean)
        .map((id) => id.toString())
    ),
  ].map((id) => new ObjectId(id));

  const services = await db
    .collection("services")
    .find({ _id: { $in: ids } })
    .toArray();

  const byId = new Map(
    services.map((service) => [String(service._id), service])
  );

  return bookings.map((booking) => {
    if (booking.serviceTitle) {
      return booking;
    }

    const service = byId.get(String(booking.serviceId));
    if (!service) {
      return booking;
    }

    return {
      ...booking,
      serviceTitle: service.serviceName,
      serviceImage: service.images?.[0] ?? null,
      servicePrice: service.price ?? null,
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Customer                                                                   */
/* -------------------------------------------------------------------------- */

// POST /api/bookings - a customer requests a date for an approved service.
router.post(
  "/",
  requireAuth,
  requireRole(["customer"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const { serviceId, eventDate, eventLocation, message } = req.body ?? {};

      const serviceObjectId = toObjectId(serviceId);
      if (!serviceObjectId) {
        return res.status(400).json({ error: "A valid service is required." });
      }

      if (!eventDate) {
        return res.status(400).json({ error: "Event date is required." });
      }

      const parsedDate = new Date(eventDate);
      if (Number.isNaN(parsedDate.getTime())) {
        return res.status(400).json({ error: "Event date is not valid." });
      }

      if (!String(eventLocation ?? "").trim()) {
        return res.status(400).json({ error: "Event location is required." });
      }

      const service = await db
        .collection("services")
        .findOne({ _id: serviceObjectId });

      if (!service) {
        return res.status(404).json({ error: "Service not found." });
      }

      if (service.status !== "approved") {
        return res
          .status(409)
          .json({ error: "This service is not accepting bookings right now." });
      }

      const customerId = String(req.user.id);

      // One open request per customer/service keeps vendors from being spammed.
      const existing = await db.collection("bookings").findOne({
        serviceId: serviceObjectId,
        ...ownerFilter("customerId", customerId),
        status: { $in: ["pending", "accepted"] },
      });

      if (existing) {
        return res.status(409).json({
          error:
            existing.status === "accepted"
              ? "You already have a confirmed booking for this service."
              : "You already have a pending request for this service.",
        });
      }

      const now = new Date();
      const booking = {
        serviceId: serviceObjectId,
        // Never trust a client-supplied vendor: take it from the listing.
        vendorId: String(service.vendorId),
        customerId,
        customerName: req.user.name || "",
        customerEmail: req.user.email || "",
        serviceTitle: service.serviceName,
        serviceImage: service.images?.[0] ?? null,
        servicePrice: service.price ?? null,
        vendorName: service.vendorName || null,
        eventDate: parsedDate,
        eventLocation: String(eventLocation).trim(),
        message: String(message ?? "").trim(),
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };

      const result = await db.collection("bookings").insertOne(booking);

      return res.status(201).json({
        message: "Booking request sent.",
        booking: serializeBooking({ ...booking, _id: result.insertedId }),
      });
    } catch (error) {
      console.error("Booking POST error:", error);
      return res.status(500).json({ error: "Could not create the booking." });
    }
  }
);

// GET /api/bookings/customer - the customer's own requests.
router.get(
  "/customer",
  requireAuth,
  requireRole(["customer"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const bookings = await db
        .collection("bookings")
        .find(ownerFilter("customerId", req.user.id))
        .sort({ createdAt: -1 })
        .toArray();

      const hydrated = await withServiceSnapshots(db, bookings);

      return res.json(hydrated.map(serializeBooking));
    } catch (error) {
      console.error("Customer bookings GET error:", error);
      return res.status(500).json({ error: "Could not load your bookings." });
    }
  }
);

/* -------------------------------------------------------------------------- */
/* Vendor                                                                     */
/* -------------------------------------------------------------------------- */

// GET /api/bookings/vendor - requests addressed to the signed-in vendor.
router.get(
  "/vendor",
  requireAuth,
  requireRole(["vendor"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const bookings = await db
        .collection("bookings")
        .find(ownerFilter("vendorId", req.user.id))
        .sort({ createdAt: -1 })
        .toArray();

      const hydrated = await withServiceSnapshots(db, bookings);

      return res.json(hydrated.map(serializeBooking));
    } catch (error) {
      console.error("Vendor bookings GET error:", error);
      return res.status(500).json({ error: "Could not load booking requests." });
    }
  }
);

/* -------------------------------------------------------------------------- */
/* Shared                                                                     */
/* -------------------------------------------------------------------------- */

// PATCH /api/bookings/:id - vendor accepts/rejects, customer cancels.
router.patch("/:id", requireAuth, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const bookingId = toObjectId(req.params.id);
    const { status } = req.body ?? {};

    if (!bookingId) {
      return res.status(400).json({ error: "Invalid booking id." });
    }

    if (!BOOKING_STATUSES.includes(status)) {
      return res.status(400).json({ error: "Invalid booking status." });
    }

    const booking = await db
      .collection("bookings")
      .findOne({ _id: bookingId });

    if (!booking) {
      return res.status(404).json({ error: "Booking not found." });
    }

    const isVendor = String(booking.vendorId) === String(req.user.id);
    const isCustomer = String(booking.customerId) === String(req.user.id);

    if (!isVendor && !isCustomer) {
      return res
        .status(403)
        .json({ error: "You cannot change this booking." });
    }

    if (isVendor && !VENDOR_TRANSITIONS.includes(status)) {
      return res
        .status(403)
        .json({ error: "Vendors can only accept or reject requests." });
    }

    if (isCustomer && !CUSTOMER_TRANSITIONS.includes(status)) {
      return res
        .status(403)
        .json({ error: "Customers can only cancel their own requests." });
    }

    if (booking.status !== "pending") {
      return res
        .status(409)
        .json({ error: "Only pending bookings can be updated." });
    }

    await db.collection("bookings").updateOne(
      { _id: bookingId },
      { $set: { status, updatedAt: new Date() } }
    );

    return res.json({ message: `Booking ${status}.`, status });
  } catch (error) {
    console.error("Booking PATCH error:", error);
    return res.status(500).json({ error: "Could not update the booking." });
  }
});

export default router;

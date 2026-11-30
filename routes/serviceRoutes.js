import express from "express";
import { ObjectId } from "mongodb";

import {
  optionalAuth,
  requireAuth,
  requireRole,
} from "../middleware/auth.js";

const router = express.Router();

const FREE_PLAN_ACTIVE_LIMIT = 3;
const MAX_IMAGES = 5;

function toObjectId(value) {
  const id = String(value ?? "");
  return ObjectId.isValid(id) ? new ObjectId(id) : null;
}

/** 
 * Services store `vendorId` as the Better Auth user id string, but older
 * documents used ObjectId values. Match both so a vendor never loses their
 * listings during the migration window.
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

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeImages(images) {
  if (!Array.isArray(images)) {
    return [];
  }

  return images
    .filter((image) => typeof image === "string" && image.trim())
    .map((image) => image.trim())
    .slice(0, MAX_IMAGES);
}

function publicService(service) {
  return {
    ...service,
    _id: service._id?.toString?.() ?? service._id,
    vendorId: service.vendorId?.toString?.() ?? service.vendorId,
  };
}

/**
 * Older listings have no vendor name snapshot. Resolve it from `users` so the
 * admin queue can show who submitted each service.
 */
async function withVendorNames(db, services) {
  const missing = services.filter(
    (service) => !service.vendorName && service.vendorId
  );

  if (missing.length === 0) {
    return services;
  }

  const ids = [...new Set(missing.map((service) => String(service.vendorId)))];
  const clauses = ids.flatMap((id) => {
    const objectId = toObjectId(id);
    return objectId ? [{ _id: id }, { _id: objectId }] : [{ _id: id }];
  });

  const users = await db
    .collection("users")
    .find({ $or: clauses })
    .project({ name: 1, businessName: 1 })
    .toArray();

  const byId = new Map(users.map((user) => [String(user._id), user]));

  return services.map((service) => {
    if (service.vendorName) {
      return service;
    }

    const vendor = byId.get(String(service.vendorId));

    return {
      ...service,
      vendorName: vendor?.businessName || vendor?.name || "WedPlan Vendor",
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Public marketplace                                                         */
/* -------------------------------------------------------------------------- */

// GET /api/services - approved listings only, with optional search.
router.get("/", async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { q, category, sort } = req.query;
    const filter = { status: "approved" };

    if (typeof category === "string" && category.trim() && category !== "All") {
      filter.category = category.trim();
    }

    if (typeof q === "string" && q.trim()) {
      const regex = new RegExp(escapeRegex(q.trim()), "i");
      filter.$or = [
        { serviceName: regex },
        { location: regex },
        { category: regex },
      ];
    }

    const sortOption =
      sort === "price-asc"
        ? { price: 1 }
        : sort === "price-desc"
          ? { price: -1 }
          : { createdAt: -1 };

    const services = await db
      .collection("services")
      .find(filter)
      .sort(sortOption)
      .toArray();

    return res.json(services.map(publicService));
  } catch (error) {
    console.error("Services GET error:", error);
    return res.status(500).json({ error: "Could not load services." });
  }
});

/* -------------------------------------------------------------------------- */
/* Vendor                                                                     */
/* -------------------------------------------------------------------------- */

// GET /api/services/vendor - the signed-in vendor's own listings.
router.get(
  "/vendor",
  requireAuth,
  requireRole(["vendor"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const services = await db
        .collection("services")
        .find(ownerFilter("vendorId", req.user.id))
        .sort({ createdAt: -1 })
        .toArray();

      const withNames = await withVendorNames(db, services);

      return res.json(withNames.map(publicService));
    } catch (error) {
      console.error("Vendor services GET error:", error);
      return res.status(500).json({ error: "Could not load your services." });
    }
  }
);

// POST /api/services - vendors submit a listing for admin approval.
router.post("/", requireAuth, requireRole(["vendor"]), async (req, res) => {
  try {
    const db = req.app.locals.db;
    const { serviceName, category, description, price, location, images } =
      req.body ?? {};

    if (!serviceName?.trim() || !category?.trim() || !location?.trim()) {
      return res
        .status(400)
        .json({ error: "Service name, category and location are required." });
    }

    const numericPrice = Number(price);
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
      return res
        .status(400)
        .json({ error: "Price must be a number greater than zero." });
    }

    const vendorId = String(req.user.id);

    if (req.user.subscriptionPlan !== "premium") {
      const activeServices = await db.collection("services").countDocuments({
        ...ownerFilter("vendorId", vendorId),
        status: { $in: ["pending", "approved"] },
      });

      if (activeServices >= FREE_PLAN_ACTIVE_LIMIT) {
        return res.status(403).json({
          error: `The free plan allows ${FREE_PLAN_ACTIVE_LIMIT} active services. Upgrade to premium to add more.`,
          code: "PLAN_LIMIT_REACHED",
        });
      }
    }

    const now = new Date();
    const service = {
      vendorId,
      vendorName: req.user.businessName || req.user.name || "",
      serviceName: serviceName.trim(),
      category: category.trim(),
      description: typeof description === "string" ? description.trim() : "",
      price: numericPrice,
      location: location.trim(),
      images: normalizeImages(images),
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    const result = await db.collection("services").insertOne(service);

    return res.status(201).json({
      message: "Service submitted for approval.",
      serviceId: result.insertedId.toString(),
      service: publicService({ ...service, _id: result.insertedId }),
    });
  } catch (error) {
    console.error("Service POST error:", error);
    return res.status(500).json({ error: "Could not add the service." });
  }
});

// PATCH /api/services/:id - vendor edits their own listing.
router.patch(
  "/:id",
  requireAuth,
  requireRole(["vendor"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const serviceId = toObjectId(req.params.id);

      if (!serviceId) {
        return res.status(400).json({ error: "Invalid service id." });
      }

      const service = await db.collection("services").findOne({ _id: serviceId });

      if (!service) {
        return res.status(404).json({ error: "Service not found." });
      }

      if (String(service.vendorId) !== String(req.user.id)) {
        return res
          .status(403)
          .json({ error: "You can only edit your own services." });
      }

      const updates = {};
      const { serviceName, category, description, price, location, images } =
        req.body ?? {};

      if (serviceName !== undefined) {
        if (!String(serviceName).trim()) {
          return res.status(400).json({ error: "Service name is required." });
        }
        updates.serviceName = String(serviceName).trim();
      }

      if (category !== undefined) {
        if (!String(category).trim()) {
          return res.status(400).json({ error: "Category is required." });
        }
        updates.category = String(category).trim();
      }

      if (location !== undefined) {
        if (!String(location).trim()) {
          return res.status(400).json({ error: "Location is required." });
        }
        updates.location = String(location).trim();
      }

      if (description !== undefined) {
        updates.description = String(description ?? "").trim();
      }

      if (price !== undefined) {
        const numericPrice = Number(price);
        if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
          return res
            .status(400)
            .json({ error: "Price must be a number greater than zero." });
        }
        updates.price = numericPrice;
      }

      if (images !== undefined) {
        updates.images = normalizeImages(images);
      }

      // Editing a rejected listing resubmits it, so the free-plan limit has to
      // be checked again before it becomes pending.
      const resubmitting = service.status === "rejected";
      if (resubmitting && req.user.subscriptionPlan !== "premium") {
        const otherActive = await db.collection("services").countDocuments({
          ...ownerFilter("vendorId", req.user.id),
          _id: { $ne: serviceId },
          status: { $in: ["pending", "approved"] },
        });

        if (otherActive >= FREE_PLAN_ACTIVE_LIMIT) {
          return res.status(403).json({
            error: `The free plan allows ${FREE_PLAN_ACTIVE_LIMIT} active services. Upgrade to premium to resubmit.`,
            code: "PLAN_LIMIT_REACHED",
          });
        }

        updates.status = "pending";
      }

      updates.updatedAt = new Date();

      await db
        .collection("services")
        .updateOne({ _id: serviceId }, { $set: updates });

      const updated = await db
        .collection("services")
        .findOne({ _id: serviceId });

      return res.json({
        message: resubmitting
          ? "Service updated and submitted for approval."
          : "Service updated.",
        service: publicService(updated),
      });
    } catch (error) {
      console.error("Service PATCH error:", error);
      return res.status(500).json({ error: "Could not update the service." });
    }
  }
);

// DELETE /api/services/:id - vendor deletes their own listing.
router.delete(
  "/:id",
  requireAuth,
  requireRole(["vendor"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const serviceId = toObjectId(req.params.id);

      if (!serviceId) {
        return res.status(400).json({ error: "Invalid service id." });
      }

      const service = await db.collection("services").findOne({ _id: serviceId });

      if (!service) {
        return res.status(404).json({ error: "Service not found." });
      }

      if (String(service.vendorId) !== String(req.user.id)) {
        return res
          .status(403)
          .json({ error: "You can only delete your own services." });
      }

      await db.collection("services").deleteOne({ _id: serviceId });

      return res.json({ message: "Service deleted." });
    } catch (error) {
      console.error("Service DELETE error:", error);
      return res.status(500).json({ error: "Could not delete the service." });
    }
  }
);

/* -------------------------------------------------------------------------- */
/* Admin moderation                                                           */
/* -------------------------------------------------------------------------- */

// GET /api/services/admin - every listing, newest first.
router.get(
  "/admin",
  requireAuth,
  requireRole(["admin"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const services = await db
        .collection("services")
        .find({})
        .sort({ createdAt: -1 })
        .toArray();

      const withNames = await withVendorNames(db, services);

      return res.json(withNames.map(publicService));
    } catch (error) {
      console.error("Admin services GET error:", error);
      return res.status(500).json({ error: "Could not load services." });
    }
  }
);

// PATCH /api/services/:id/status - admin approves or rejects a listing.
router.patch(
  "/:id/status",
  requireAuth,
  requireRole(["admin"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const serviceId = toObjectId(req.params.id);
      const { status } = req.body ?? {};

      if (!serviceId) {
        return res.status(400).json({ error: "Invalid service id." });
      }

      if (!["approved", "rejected"].includes(status)) {
        return res
          .status(400)
          .json({ error: "Status must be 'approved' or 'rejected'." });
      }

      const result = await db.collection("services").updateOne(
        { _id: serviceId },
        {
          $set: {
            status,
            reviewedAt: new Date(),
            reviewedBy: String(req.user.id),
            updatedAt: new Date(),
          },
        }
      );

      if (result.matchedCount === 0) {
        return res.status(404).json({ error: "Service not found." });
      }

      return res.json({ message: `Service ${status}.`, status });
    } catch (error) {
      console.error("Service status PATCH error:", error);
      return res.status(500).json({ error: "Could not update the status." });
    }
  }
);

/* -------------------------------------------------------------------------- */
/* Service detail                                                             */
/* -------------------------------------------------------------------------- */

// GET /api/services/:id - approved listings are public; owners/admins can
// preview pending or rejected ones.
router.get("/:id", optionalAuth, async (req, res) => {
  try {
    const db = req.app.locals.db;
    const serviceId = toObjectId(req.params.id);

    if (!serviceId) {
      return res.status(404).json({ error: "Service not found." });
    }

    const service = await db.collection("services").findOne({ _id: serviceId });

    if (!service) {
      return res.status(404).json({ error: "Service not found." });
    }

    if (service.status !== "approved") {
      const isOwner =
        req.user && String(service.vendorId) === String(req.user.id);
      const isAdmin = req.user?.role === "admin";

      if (!isOwner && !isAdmin) {
        return res.status(404).json({ error: "Service not found." });
      }
    }

    const vendorId = toObjectId(service.vendorId);
    const vendor = vendorId
      ? await db.collection("users").findOne({ _id: vendorId })
      : null;

    return res.json({
      ...publicService(service),
      vendor: vendor
        ? {
            id: String(vendor._id),
            name: vendor.name || "WedPlan Vendor",
            email: vendor.email,
            businessName: vendor.businessName || null,
            image: vendor.image || null,
            joined: vendor.createdAt || null,
          }
        : null,
    });
  } catch (error) {
    console.error("Service detail GET error:", error);
    return res.status(500).json({ error: "Could not load the service." });
  }
});

export default router;

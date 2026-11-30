import express from "express";
import { ObjectId } from "mongodb";

import { requireAuth, requireRole } from "../middleware/auth.js";

const router = express.Router();

function toObjectId(value) {
  const id = String(value ?? "");
  return ObjectId.isValid(id) ? new ObjectId(id) : null;
}

/** Matches both string ids and legacy ObjectId ids. */ 
function idFilter(value) {
  const id = String(value ?? "");
  const clauses = [{ _id: id }];
  const objectId = toObjectId(id);

  if (objectId) {
    clauses.push({ _id: objectId });
  }

  return { $or: clauses };
}

function serializeUser(user) {
  return {
    _id: user._id?.toString?.() ?? user._id,
    id: String(user.id || user._id || ""),
    name: user.name || "",
    email: user.email || "",
    role: user.role || "customer",
    businessName: user.businessName || null,
    subscriptionPlan: user.subscriptionPlan || "free",
    isBlocked: Boolean(user.isBlocked || user.blocked),
    createdAt: user.createdAt || null,
  };
}

// GET /api/admin/users - every account, without credentials.
router.get(
  "/users",
  requireAuth,
  requireRole(["admin"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const users = await db
        .collection("users")
        .find({})
        .sort({ createdAt: -1 })
        .project({
          name: 1,
          email: 1,
          role: 1,
          businessName: 1,
          subscriptionPlan: 1,
          isBlocked: 1,
          blocked: 1,
          createdAt: 1,
        })
        .toArray();

      return res.json(users.map(serializeUser));
    } catch (error) {
      console.error("Admin users GET error:", error);
      return res.status(500).json({ error: "Could not load users." });
    }
  }
);

// PATCH /api/admin/users/:id/block - block or unblock an account.
router.patch(
  "/users/:id/block",
  requireAuth,
  requireRole(["admin"]),
  async (req, res) => {
    try {
      const db = req.app.locals.db;
      const { isBlocked } = req.body ?? {};
      const userId = req.params.id;

      if (typeof isBlocked !== "boolean") {
        return res
          .status(400)
          .json({ error: "'isBlocked' must be true or false." });
      }

      if (String(userId) === String(req.user.id)) {
        return res
          .status(403)
          .json({ error: "You cannot block your own account." });
      }

      const targetUser = await db
        .collection("users")
        .findOne(idFilter(userId));

      if (!targetUser) {
        return res.status(404).json({ error: "User not found." });
      }

      if ((targetUser.role || "customer") === "admin") {
        return res.status(403).json({ error: "You cannot block an admin." });
      }

      const now = new Date();
      await db.collection("users").updateOne(idFilter(userId), {
        $set: {
          // `blocked` is the Better Auth field; `isBlocked` is kept for older
          // documents and the admin table.
          blocked: isBlocked,
          isBlocked,
          updatedAt: now,
        },
      });

      if (isBlocked) {
        // Blocking must end active sessions so the user is signed out on their
        // next request instead of keeping a cached session for days.
        const sessionClauses = [
          { userId: String(userId) },
          { userId: toObjectId(userId) },
        ].filter((clause) => clause.userId !== null);

        await db
          .collection("sessions")
          .deleteMany({ $or: sessionClauses });
      }

      return res.json({
        message: `User ${isBlocked ? "blocked" : "unblocked"}.`,
        isBlocked,
      });
    } catch (error) {
      console.error("Admin block PATCH error:", error);
      return res.status(500).json({ error: "Could not update the user." });
    }
  }
);

export default router;

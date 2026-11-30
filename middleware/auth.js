import { ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "../auth.js";
import { db } from "../lib/db.js";
import { verifyUserJwt } from "../lib/jwt.js";

/** Must match the `baseURL` in auth.js - Better Auth signs tokens with it. */ 
const AUTH_BASE_URL = (
  process.env.BETTER_AUTH_URL
).replace(/\/+$/, "");
const JWKS = createRemoteJWKSet(new URL(`${AUTH_BASE_URL}/api/auth/jwks`));

/**
 * Reads the current user document so role/plan/blocked always reflect the
 * database instead of a stale token.
 */
async function getFreshUser(userId, email, fallbackUser = {}) {
  try {
    const usersCol = db.collection("users");
    const query = [];

    if (userId) {
      query.push({ _id: userId });
      if (ObjectId.isValid(String(userId))) {
        query.push({ _id: new ObjectId(String(userId)) });
      }
    }
    if (email) query.push({ email });

    if (query.length > 0) {
      const doc = await usersCol.findOne({ $or: query });
      if (doc) {
        return {
          ...fallbackUser,
          ...doc,
          id: String(doc.id || doc._id || userId || ""),
          role: doc.role || fallbackUser.role || "customer",
        };
      }
    }
  } catch (err) {
    console.warn("Fresh user lookup skipped/failed:", err?.message || err);
  }

  return {
    ...fallbackUser,
    id: userId || fallbackUser.id,
    email: email || fallbackUser.email,
    role: fallbackUser.role || "customer",
  };
}

/**
 * Resolves the caller from either a Bearer JWT (Better Auth JWKS token or the
 * HS256 token minted by `/api/auth/jwt`) or a Better Auth session cookie.
 * Returns `null` when no valid credentials are present.
 */
async function resolveRequestUser(req) {
  // 1. Authorization header -> Bearer JWT.
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";

  if (token) {
    let payload;

    try {
      ({ payload } = await jwtVerify(token, JWKS, {
        issuer: AUTH_BASE_URL,
        audience: AUTH_BASE_URL,
      }));
    } catch (jwksError) {
      // `/api/auth/jwt` mints HS256 tokens with the shared secret; every other
      // token comes from Better Auth's JWKS. Support both without weakening
      // either check (invalid signatures still throw and become 401 below).
      payload = verifyUserJwt(token);
    }

    const tokenUserId = payload.sub || payload.id || payload.userId;
    if (!tokenUserId && !payload.email) {
      return null;
    }

    const user = await getFreshUser(tokenUserId, payload.email, {
      ...payload,
      role: payload.role || "customer",
    });

    return { user, authType: "jwt" };
  }

  // 2. Fallback: Better Auth session cookie.
  const session = await auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
  });

  if (!session || !session.user) {
    return null;
  }

  const user = await getFreshUser(
    session.user.id,
    session.user.email,
    session.user
  );

  return { user, authType: "session" };
}

export const requireAuth = async (req, res, next) => {
  try {
    const resolved = await resolveRequestUser(req);

    if (!resolved) {
      return res.status(401).json({ error: "Unauthorized. Please log in." });
    }

    if (resolved.user?.isBlocked || resolved.user?.blocked) {
      return res
        .status(403)
        .json({ error: "Forbidden. Your account is blocked." });
    }

    req.user = resolved.user;
    req.authType = resolved.authType;
    return next();
  } catch (error) {
    console.error("Auth middleware error:", error);
    return res
      .status(401)
      .json({ error: "Unauthorized. Invalid JWT token." });
  }
};

/**
 * Attaches `req.user` when credentials are present but never rejects the
 * request. Used by endpoints that show extra data to owners/admins, such as a
 * vendor previewing their own pending service.
 */
export const optionalAuth = async (req, res, next) => {
  try {
    const resolved = await resolveRequestUser(req);

    if (resolved && !(resolved.user?.isBlocked || resolved.user?.blocked)) {
      req.user = resolved.user;
      req.authType = resolved.authType;
    }
  } catch (error) {
    // Bad/expired credentials must not fail a public request.
    console.warn("optionalAuth skipped:", error?.message || error);
  }

  return next();
};

export const requireRole = (...allowedRoles) => {
  const roles = allowedRoles.flat().map((role) => String(role).toLowerCase());

  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: "Unauthorized. Please log in." });
    }

    if (req.user?.isBlocked || req.user?.blocked) {
      return res
        .status(403)
        .json({ error: "Forbidden. Your account is blocked." });
    }

    const userRole = String(req.user.role || "customer").toLowerCase();
    if (roles.length > 0 && !roles.includes(userRole)) {
      return res
        .status(403)
        .json({ error: "Forbidden. Insufficient permissions." });
    }

    return next();
  };
};

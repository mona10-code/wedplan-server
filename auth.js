import "dotenv/config";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { client, db } from "./lib/db.js";

/**
 * Public URL of the API process itself. This is where JWKS lives and what the
 * JWT middleware verifies `iss`/`aud` against.
 *
 * It is NOT the URL Google redirects to - see `publicURL` below. Keeping them
 * separate is what makes the Next.js `/api/auth/*` proxy work.
 */
const serverURL = (
  process.env.BETTER_AUTH_URL || `http://localhost:${process.env.PORT || 5000}`
).replace(/\/+$/, "");

/** The Next.js app origin: allowed to call the API and receive OAuth redirects. */
const clientURL = (
  process.env.CLIENT_URL ||
  process.env.NEXT_PUBLIC_APP_URL ||
  serverURL
).replace(/\/+$/, "");

/**
 * Origin the BROWSER uses for auth. The Next.js app proxies `/api/auth/*` to
 * this API, so Better Auth must publish every browser-facing URL here:
 *
 *   - Google's `redirect_uri` -> {publicURL}/api/auth/callback/google
 *   - `callbackURL` / `errorCallbackURL` validation
 *
 * If `baseURL` were the API origin, the OAuth `state` cookie would be written
 * on the app origin (the request comes through the proxy) while Google sends
 * the browser to the API origin. The API never sees that cookie and the
 * callback fails with `state_mismatch` / `please_restart_the_process` - the
 * "we could not complete Google sign-in" screen.
 *
 * Defaults to CLIENT_URL, so a normal Vercel deploy needs no extra variable.
 */
const publicURL = (
  process.env.BETTER_AUTH_PUBLIC_URL || clientURL
).replace(/\/+$/, "");

/**
 * Cookies are only marked `SameSite=None; Secure` when the browser reaches auth
 * over HTTPS. On `http://localhost` browsers reject that combination (and some
 * reject it on plain-HTTP LAN hosts), which would break local dev.
 */
const isHttps = publicURL.startsWith("https://") || serverURL.startsWith("https://");

const devOrigins =
  process.env.NODE_ENV === "production"
    ? []
    : ["http://localhost:3000", "http://localhost:5000"];

const trustedOrigins = Array.from(
  new Set([clientURL, publicURL, serverURL, ...devOrigins].filter(Boolean))
);

const googleProvider =
  process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? {
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        prompt: "select_account",
      }
    : null;

if (googleProvider) {
  console.log(
    `[auth] Google authorized redirect URI: ${publicURL}/api/auth/callback/google`
  );
}

if (publicURL !== clientURL) {
  console.warn(
    `[auth] BETTER_AUTH_PUBLIC_URL (${publicURL}) differs from CLIENT_URL (${clientURL}). OAuth will fail unless that origin is also reachable by the browser and trusted.`
  );
}

export const authBaseURL = serverURL;
export const authPublicURL = publicURL;

export const auth = betterAuth({
  // Must be the origin the browser talks to (the Next.js app), not the API.
  baseURL: publicURL,
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins,

  advanced: {
    defaultCookieAttributes: {
      // The session/state cookies belong to the app origin because every auth
      // request goes through the Next.js proxy.
      sameSite: isHttps ? "none" : "lax",
      secure: isHttps,
      httpOnly: true,
    },
    crossSubDomainCookies: {
      enabled: false,
    },
  },

  // `usePlural` keeps the auth collections aligned with the domain collections:
  // users, sessions, accounts and verifications.
  database: mongodbAdapter(db, { client, usePlural: true }),

  emailAndPassword: {
    enabled: true,
    minPasswordLength: 6,
  },

  user: {
    additionalFields: {
      // Chosen by the user at sign-up. Admins can change it from the dashboard.
      role: {
        type: "string",
        required: false,
        defaultValue: "customer",
        input: true,
      },
      businessName: {
        type: "string",
        required: false,
        input: true,
      },
      // Never accepted from the client - only the billing/admin flows may set it.
      subscriptionPlan: {
        type: "string",
        required: false,
        defaultValue: "free",
        input: false,
      },
      blocked: {
        type: "boolean",
        required: false,
        defaultValue: false,
        input: false,
      },
    },
  },

  socialProviders: googleProvider ? { google: googleProvider } : {},

  account: {
    accountLinking: {
      // A user who registered with email/password can later press "Google" with
      // the same address instead of hitting an "account already exists" wall.
      enabled: true,
      trustedProviders: ["google"],
    },
  },

  plugins: [
    // Pin the token issuer/audience to the API origin. `baseURL` is now the
    // app origin, and the API middleware verifies tokens against
    // `BETTER_AUTH_URL`; without pinning, every Bearer token would be rejected
    // after this change.
    jwt({
      jwt: {
        issuer: serverURL,
        audience: serverURL,
      },
    }),
  ],

  databaseHooks: {
    user: {
      create: {
        before: async (user, ctx) => {
          // Read the role the visitor picked on /sign-up. It is a short-lived
          // cookie on the app origin and reaches us through the proxy on the
          // OAuth callback.
          const requestHeaders = ctx?.request?.headers;
          const cookieHeader =
            typeof requestHeaders?.get === "function"
              ? requestHeaders.get("cookie") || ""
              : requestHeaders?.cookie || "";

          const cookies = {};
          for (const part of String(cookieHeader).split(";")) {
            const trimmed = part.trim();
            if (!trimmed) continue;
            const idx = trimmed.indexOf("=");
            if (idx === -1) continue;
            const name = trimmed.slice(0, idx);
            try {
              cookies[name] = decodeURIComponent(trimmed.slice(idx + 1));
            } catch {
              cookies[name] = trimmed.slice(idx + 1);
            }
          }

          const pendingRole = cookies.wedplan_pending_role;
          const safeRole =
            pendingRole === "vendor"
              ? "vendor"
              : user.role === "vendor"
                ? "vendor"
                : "customer";

          return {
            data: {
              ...user,
              role: safeRole,
            },
          };
        },
      },
    },
  },
});

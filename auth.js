import "dotenv/config";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { client, db } from "./lib/db.js";

/**
 * Public URL of this API. Google redirects here after consent, so it must match
 * the Authorized redirect URI in Google Cloud Console:
 *   {BETTER_AUTH_URL}/api/auth/callback/google
 */ 
const serverURL = (
  process.env.BETTER_AUTH_URL || `${process.env.PORT || 5000}`
).replace(/\/+$/, "");

/** The Next.js app origin: allowed to call the API and receive OAuth redirects. */
const clientURL = (
  process.env.CLIENT_URL ||
  process.env.NEXT_PUBLIC_APP_URL
).replace(/\/+$/, "");

const googleProvider =
  process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
    ? {
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        prompt: "select_account",
      }
    : null;

export const auth = betterAuth({
  baseURL: serverURL,
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins: Array.from(new Set([clientURL, serverURL])),

  advanced: {
    defaultCookieAttributes: {
      sameSite:"none",
      secure: true,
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
    jwt(),
  ],

  databaseHooks: {
      user: {
        create: {
          before: async (user, ctx) => {
            const cookieHeader =
              ctx?.request?.headers?.get?.("cookie") ||
              ctx?.request?.headers?.cookie ||
              "";

            const cookies = Object.fromEntries(
              cookieHeader
                .split(";")
                .map((part) => part.trim())
                .filter(Boolean)
                .map((part) => {
                  const idx = part.indexOf("=");
                  if (idx === -1) return [part, ""];
                  return [
                    part.slice(0, idx),
                    decodeURIComponent(part.slice(idx + 1)),
                  ];
                })
            );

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
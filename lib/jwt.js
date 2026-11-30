import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET || process.env.BETTER_AUTH_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";

export function signUserJwt(user) {
  if (!JWT_SECRET) {
    throw new Error("JWT_SECRET or BETTER_AUTH_SECRET is missing");
  }

  return jwt.sign(
    {
      sub: String(user.id || user._id),
      id: String(user.id || user._id),
      email: user.email,
      role: user.role,
      name: user.name,
      businessName: user.businessName,
      subscriptionPlan: user.subscriptionPlan || "free",
      isBlocked: Boolean(user.isBlocked),
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
} 

export function verifyUserJwt(token) {
  if (!JWT_SECRET) {
    throw new Error("JWT_SECRET or BETTER_AUTH_SECRET is missing");
  }

  return jwt.verify(token, JWT_SECRET);
}
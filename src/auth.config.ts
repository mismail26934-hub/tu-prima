import type { NextAuthConfig } from "next-auth";
import { AUTH_BASE_PATH } from "@/lib/auth-path";

function authUrlIsHttps() {
  const url = (process.env.AUTH_URL || process.env.NEXTAUTH_URL || "").trim();
  return url.startsWith("https://");
}

/** Production always sets Secure (ICTQA). HTTP only in `next dev` without https AUTH_URL. */
const https =
  process.env.NODE_ENV === "production" || authUrlIsHttps();

/** Edge-compatible config only (no Node/fs). Used by middleware. */
export const authConfig = {
  basePath: AUTH_BASE_PATH,
  session: {
    strategy: "jwt",
    maxAge: 10 * 60 * 60, // 10 jam
    updateAge: 60 * 60, // 1 jam
  },
  pages: {
    // Avoid Hostinger WAF blocks on /login and /api/auth/error
    signIn: "/sign-in",
    error: "/auth-gagal",
  },
  providers: [],
  trustHost: true,
  // Secure cookies require HTTPS. `next start` / production always Secure.
  // HTTP local fallback is only `next dev` without https AUTH_URL.
  useSecureCookies: https,
  cookies: {
    sessionToken: {
      name: https ? "__Secure-authjs.session-token" : "authjs.session-token",
      options: {
        httpOnly: true,
        sameSite: "lax" as const,
        path: "/",
        secure: https,
      },
    },
  },
} satisfies NextAuthConfig;

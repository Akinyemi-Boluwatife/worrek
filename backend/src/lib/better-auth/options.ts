import type { BetterAuthOptions } from "better-auth";

export const trustedOrigins = [
  "http://localhost:8787",
  "https://worrek.site",
  "https://api.worrek.site",
  "https://worrek-backend-dev.boluakinyemi500.workers.dev",
];

export const betterAuthOptions: BetterAuthOptions = {
  appName: "Worrek",

  basePath: "/api/auth",

  emailAndPassword: {
    enabled: true,
  },

  trustedOrigins,
};

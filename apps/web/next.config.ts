import type { NextConfig } from "next";
import path from "node:path";

// The API token lives in the repo-root .env, which Next does not read from apps/web.
try {
  process.loadEnvFile(path.resolve(__dirname, "../../.env"));
} catch {}

const nextConfig: NextConfig = {
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: "http://127.0.0.1:3002/api/:path*",
      },
    ];
  },
};

export default nextConfig;

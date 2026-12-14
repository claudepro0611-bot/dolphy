import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    // Client router cache for pages opened without a prefetch (sidebar links
    // prefetch on hover only): reuse a visited page's RSC payload for 2 min so
    // going back to a section doesn't wait on the network for its shell.
    // Dashboard pages are client shells whose data is fetched in the browser
    // (and kept fresh by lib/pageCache), so a cached shell is never stale data.
    staleTimes: {
      dynamic: 120,
    },
    // Billing receipts (up to 5 MB) are uploaded through a server action.
    serverActions: {
      bodySizeLimit: '6mb',
    },
  },
};

export default nextConfig;

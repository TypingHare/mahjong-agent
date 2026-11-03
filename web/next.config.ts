import type { NextConfig } from "next";
import { hostname, networkInterfaces } from "node:os";

const nextConfig: NextConfig = {
  devIndicators: false,
  // Next's development client also needs access through the LAN addresses we print.
  // Enumerate this host's interfaces instead of allowing arbitrary external origins.
  allowedDevOrigins: [
    "localhost",
    "127.0.0.1",
    hostname(),
    ...Object.values(networkInterfaces()).flatMap((entries) =>
      (entries ?? [])
        .filter((entry) => entry.family === "IPv4")
        .map((entry) => entry.address),
    ),
  ],
};

export default nextConfig;

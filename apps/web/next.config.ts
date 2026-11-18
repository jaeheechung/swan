import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 워크스페이스 패키지를 TS 소스 그대로 가져와 빌드
  transpilePackages: ["@swan/contracts", "@swan/scheduler", "@swan/agent"],
};

export default nextConfig;

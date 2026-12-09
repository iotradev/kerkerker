import type { NextConfig } from "next";

/**
 * 公开只读接口的边缘缓存。
 *
 * 这些路由每次都跑函数 + 拉外部数据源（/api/shorts/list 实测 4s、MISS），
 * 但内容对所有访客一致、几分钟内不会变。给 CDN 单独下发
 * `Vercel-CDN-Cache-Control`（Next 不管这个头），浏览器侧给短 TTL。
 * 只列不涉及 cookies/登录态的只读路由；/api/track*、/api/auth/*、
 * /api/video-proxy* 一律不缓存。
 */
const API_CACHE_HEADERS = [
  { key: "Vercel-CDN-Cache-Control", value: "public, s-maxage=300, stale-while-revalidate=600" },
  { key: "CDN-Cache-Control", value: "public, s-maxage=300, stale-while-revalidate=600" },
  { key: "Cache-Control", value: "public, max-age=60, stale-while-revalidate=300" },
];

const CACHEABLE_API_PATHS = [
  "/api/shorts/list",
  "/api/shorts/detail",
  "/api/shorts-sources",
  "/api/vod-sources",
  "/api/player-config/:path*",
  "/api/player-config",
  "/api/dailymotion",
  "/api/dailymotion-config",
];

const nextConfig: NextConfig = {
  // 启用 standalone 模式以支持 Docker 部署
  output: 'standalone',
  
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**',
      },
      {
        protocol: 'http',
        hostname: '**',
      },
    ],
    unoptimized: true,
  },

  async headers() {
    return CACHEABLE_API_PATHS.map((source) => ({
      source,
      headers: API_CACHE_HEADERS,
    }));
  },
};

export default nextConfig;

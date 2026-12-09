/**
 * CORS 预检测工具
 */

import type { CorsCheckResult } from "./types";

/**
 * 检测 CORS 支持 - 区分 CORS 错误和 HTTP 错误
 */
export async function checkCorsSupport(url: string): Promise<CorsCheckResult> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);

    // 用 GET + Range 取 2 字节，而不是 HEAD：
    // 很多国内 VOD CDN 不实现 HEAD（直接 404/405），会把一条好链接误判成"过期"。
    const response = await fetch(url, {
      method: "GET",
      mode: "cors",
      headers: { Range: "bytes=0-1" },
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (response.ok) {
      return { success: true };
    }

    return { success: false, reason: "expired", code: response.status };
  } catch (error) {
    if (
      error instanceof TypeError &&
      error.message.includes("Failed to fetch")
    ) {
      return { success: false, reason: "cors" };
    }
    return { success: false, reason: "network" };
  }
}

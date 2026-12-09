// 图片处理工具函数

// 默认占位图
const DEFAULT_PLACEHOLDER = '/movie-default-bg.jpg';

/**
 * 智能获取图片URL - 通过代理服务器获取图片
 *
 * @param imageUrl 原始图片地址
 * @param sid 豆瓣 subject id（可选）。上游图床域名已失效时，
 *            代理可用该 id 从豆瓣接口换回真实海报地址。
 */
export function getImageUrl(imageUrl: string, sid?: string | number): string {
  // 空URL返回占位图
  if (!imageUrl || imageUrl.trim() === '') {
    return DEFAULT_PLACEHOLDER;
  }
  const base = `/api/image-proxy?url=${encodeURIComponent(imageUrl)}`;
  if (sid !== undefined && sid !== null && String(sid).trim() !== '') {
    return `${base}&sid=${encodeURIComponent(String(sid))}`;
  }
  return base;
}

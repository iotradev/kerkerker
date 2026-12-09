/**
 * 豆瓣数据微服务代理 + 边缘缓存。
 *
 * 原来前端（lib/douban-service.ts）用 NEXT_PUBLIC_DOUBAN_API_URL 直连
 * iamyourfather.link0.me，实测每次 1.2~1.5s 且响应不带任何缓存头 ——
 * 首页/分类/日历/详情的数据延迟全部由它决定。走这里中转后：
 *   1. Vercel 边缘按 URL 缓存（hero/new/分类 5 分钟，详情 30 分钟）；
 *   2. 浏览器只跟自己域名说话，省一次跨域预检；
 *   3. 上游打滑时还有 stale-while-revalidate 兜着。
 *
 * 只放行已知路径，不做开放代理。/api/v1/status、/health 这类探活请求短缓存。
 */
import { NextRequest, NextResponse } from 'next/server';

const UPSTREAM = (
  process.env.DOUBAN_API_URL || 'https://iamyourfather.link0.me'
).replace(/\/+$/, '');

/**
 * 兜底数据源：api.xinn.cc.cd 上的 Cloudflare Worker（/api/v1/* 兼容层，
 * 见 douban-api-worker/src/v1.ts）。主源 5xx/超时/连不上时切过来，
 * 慢一些（豆瓣跨境抓取 1.5~3s）但站点不会变空。
 * 设 DOUBAN_FALLBACK_URL="" 可关闭兜底。
 */
const FALLBACK =
  process.env.DOUBAN_FALLBACK_URL === ''
    ? ''
    : (process.env.DOUBAN_FALLBACK_URL || 'https://api.xinn.cc.cd').replace(/\/+$/, '');

/** 主源单次预算：超过它就当打滑，立刻切兜底，不让用户干等 */
const PRIMARY_TIMEOUT_MS = 8_000;
const FALLBACK_TIMEOUT_MS = 12_000;

/** 允许代理的上游路径（相对 UPSTREAM）。detail 带一层 id。 */
const ALLOWED = new RegExp(
  '^(health' +
    '|api/v1/(hero|new|250|latest|movies|tv|status|calendar|search' +
    '|detail/[A-Za-z0-9_-]+' +
    '|[a-z0-9_-]+))$',
  'i'
);

function ttlFor(rel: string): number {
  if (rel.startsWith('api/v1/detail/')) return 1800; // 详情 30 分钟
  if (rel === 'api/v1/search') return 120; // 搜索结果 2 分钟
  if (rel === 'api/v1/status' || rel === 'health') return 30; // 探活 30s
  return 300; // 列表/分类/日历 5 分钟
}

async function fetchUpstream(
  base: string,
  rel: string,
  search: string,
  method: string,
  timeoutMs: number
): Promise<Response> {
  return fetch(`${base}/${rel}${search}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
  });
}

async function forward(req: NextRequest, segments: string[], method: string) {
  const rel = segments.join('/');
  if (!ALLOWED.test(rel)) {
    return NextResponse.json({ error: 'not found' }, { status: 404 });
  }

  const search = req.nextUrl.search;
  let upstream: Response | null = null;
  let usedFallback = false;

  try {
    const primary = await fetchUpstream(UPSTREAM, rel, search, method, PRIMARY_TIMEOUT_MS);
    // 4xx 是主源给出的真实答案（比如详情不存在），不必切兜底
    if (primary.ok || primary.status < 500) upstream = primary;
  } catch {
    // 超时/连接失败 → 走兜底
  }

  if (!upstream && FALLBACK) {
    try {
      upstream = await fetchUpstream(FALLBACK, rel, search, method, FALLBACK_TIMEOUT_MS);
      usedFallback = true;
      console.warn(`[douban] 主源不可用，已切换到兜底：${rel}`);
    } catch {
      upstream = null;
    }
  }

  if (!upstream) {
    return NextResponse.json(
      { error: 'upstream unavailable', hint: 'primary and fallback both failed' },
      { status: 504 }
    );
  }

  const body = await upstream.text();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Data-Source': usedFallback ? 'fallback' : 'primary',
  };

  if (method === 'GET' && upstream.ok) {
    // 兜底源本身更慢、数据更粗，缓存时间压短一点，主源恢复后尽快回切
    const ttl = usedFallback ? Math.min(ttlFor(rel), 120) : ttlFor(rel);
    headers['Cache-Control'] = `public, max-age=60, stale-while-revalidate=${ttl}`;
    headers['Vercel-CDN-Cache-Control'] = `public, s-maxage=${ttl}, stale-while-revalidate=${ttl * 2}`;
  } else {
    // 管理端的刷新/删除请求一律不缓存
    headers['Cache-Control'] = 'private, no-store';
  }

  return new NextResponse(body, { status: upstream.status, headers });
}

type Ctx = { params: Promise<{ segments: string[] }> };

export async function GET(req: NextRequest, ctx: Ctx) {
  const { segments } = await ctx.params;
  return forward(req, segments, 'GET');
}

export async function POST(req: NextRequest, ctx: Ctx) {
  const { segments } = await ctx.params;
  return forward(req, segments, 'POST');
}

export async function DELETE(req: NextRequest, ctx: Ctx) {
  const { segments } = await ctx.params;
  return forward(req, segments, 'DELETE');
}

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

async function forward(req: NextRequest, segments: string[], method: string) {
  const rel = segments.join('/');
  if (!ALLOWED.test(rel)) {
    return NextResponse.json({ error: 'not found' }, { status: 404 });
  }

  const target = `${UPSTREAM}/${rel}${req.nextUrl.search}`;
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
      cache: 'no-store',
    });
  } catch (err) {
    return NextResponse.json(
      { error: 'upstream unavailable', detail: String(err).slice(0, 120) },
      { status: 504 }
    );
  }

  const body = await upstream.text();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
  };

  if (method === 'GET' && upstream.ok) {
    const ttl = ttlFor(rel);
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

import { NextRequest, NextResponse } from 'next/server';

// 兜底占位图（所有取图方式都失败时返回，避免前端出现破图）
const PLACEHOLDER = '/movie-default-bg.jpg';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// 取图策略（按顺序快速失败）：
// 1) 直连源站（豆瓣图床直连即可访问，最快最稳）
// 2) wsrv.nl 图片代理（源站有防盗链时的回退）
// 注：旧版全部依赖 wsrv.link0.me，该域名已 NXDOMAIN，导致全站图片崩掉。
// 时间预算压紧：原来是 10s+6s+6s，串起来加 sid 换图能到 20s+，实测有请求卡到 60s。
const STRATEGIES: { name: string; build: (u: string) => string; timeout: number }[] = [
  { name: 'direct', build: (u: string) => u, timeout: 5000 },
  { name: 'wsrv.nl/q85', build: (u: string) => `https://wsrv.nl/?url=${encodeURIComponent(u)}&output=webp&q=85`, timeout: 3500 },
  { name: 'wsrv.nl/q100', build: (u: string) => `https://wsrv.nl/?url=${encodeURIComponent(u)}&output=webp&q=100`, timeout: 3500 },
];

/** 整条请求的硬预算：超时就直接给占位图，不让 <img> 无限挂起 */
const OVERALL_DEADLINE_MS = 12_000;

// 已确认 NXDOMAIN 的图床域名：直接跳过取图尝试，省掉超时等待
const DEAD_HOSTS = ['douban-images.aipan.me', 'wsrv.link0.me'];

// 上游数据源的图片域名已 NXDOMAIN（douban-images.aipan.me 由 sha256(原始豆瓣图片URL) 命名），
// 无法直接取图。拿到豆瓣 subject id 后，用豆瓣移动端接口换回真实海报地址。
type CoverEntry = { url: string | null; ts: number; negative: boolean };
const coverGlobal = globalThis as unknown as { __doubanCoverCache?: Map<string, CoverEntry> };
const COVER_CACHE: Map<string, CoverEntry> = (coverGlobal.__doubanCoverCache ??= new Map<
  string,
  CoverEntry
>());

const COVER_TTL = 7 * 24 * 3600 * 1000; // 正结果缓存 7 天
const COVER_NEG_TTL = 5 * 60 * 1000; // 失败结果缓存 5 分钟，避免反复打豆瓣
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';

/** 用豆瓣 subject id 换取真实海报地址（movie 接口失败再试 tv 接口） */
async function resolveCoverBySid(sid: string): Promise<string | null> {
  const now = Date.now();
  const hit = COVER_CACHE.get(sid);
  if (hit && now - hit.ts < (hit.negative ? COVER_NEG_TTL : COVER_TTL)) {
    return hit.url;
  }

  for (const kind of ['movie', 'tv']) {
    try {
      const res = await fetch(`https://m.douban.com/rexxar/api/v2/${kind}/${sid}?for_mobile=1`, {
        headers: {
          'User-Agent': MOBILE_UA,
          Referer: 'https://m.douban.com/movie/',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as { pic?: Record<string, string> };
      const pic = data?.pic ?? {};
      // 优先小图：列表/首屏用不到大图，大图单张 300KB+，拖慢首屏
      const url = pic.normal || pic.large || pic.tiny;
      if (url) {
        COVER_CACHE.set(sid, { url, ts: Date.now(), negative: false });
        console.log(`✓ sid=${sid} → ${url}`);
        return url;
      }
    } catch (error) {
      console.log(`✗ rexxar ${kind}/${sid}:`, (error as Error)?.message ?? error);
    }
  }

  COVER_CACHE.set(sid, { url: null, ts: Date.now(), negative: true });
  return null;
}

async function tryStrategy(strategy: (typeof STRATEGIES)[number], url: string): Promise<NextResponse | null> {
  try {
    const response = await fetch(strategy.build(url), {
      headers: {
        'User-Agent': UA,
        Referer: 'https://movie.douban.com/',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(strategy.timeout),
    });

    if (!response.ok) {
      console.log(`✗ ${strategy.name} HTTP ${response.status}`);
      return null;
    }

    const contentType = response.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) {
      // 上游返回了 HTML/JSON 错误页，不能当图片吐给前端
      console.log(`✗ ${strategy.name} 非图片响应: ${contentType}`);
      return null;
    }

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === 0) {
      console.log(`✗ ${strategy.name} 空响应`);
      return null;
    }

    console.log(`✓ ${strategy.name} 成功 (${buffer.byteLength} bytes)`);
    return new NextResponse(buffer, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        // 图片按 sha256/sid 定位，内容不可变 —— 让浏览器直接吃本地缓存，
        // 不再每次访问都发一次条件请求（原来 Vercel 会把 max-age 改回 0）。
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Vercel-CDN-Cache-Control': 'public, s-maxage=31536000, stale-while-revalidate=604800',
      },
    });
  } catch (error) {
    console.log(`✗ ${strategy.name} 失败:`, (error as Error)?.message ?? error);
    return null;
  }
}

export async function GET(request: NextRequest) {
  const url = request.nextUrl.searchParams.get('url');
  const sid = request.nextUrl.searchParams.get('sid');

  if (!url) {
    return NextResponse.json({ error: 'URL parameter is required' }, { status: 400 });
  }

  if (!/^https?:\/\//i.test(url)) {
    return NextResponse.json({ error: 'Only http(s) URLs are supported' }, { status: 400 });
  }

  let sourceHost = '';
  try {
    sourceHost = new URL(url).hostname;
  } catch {
    return NextResponse.json({ error: 'Invalid URL' }, { status: 400 });
  }

  const tryAll = async (target: string): Promise<NextResponse | null> => {
    for (const strategy of STRATEGIES) {
      const result = await tryStrategy(strategy, target);
      if (result) return result;
    }
    return null;
  };

  const work = async (): Promise<NextResponse | null> => {
    // 死域名没有尝试价值，直接走 sid 换图
    if (!DEAD_HOSTS.includes(sourceHost)) {
      const directResult = await tryAll(url);
      if (directResult) return directResult;
    }

    // 原地址取不到（图床域名已死/防盗链）：用豆瓣 subject id 换回真实海报再试一次
    if (sid && /^\d{4,12}$/.test(sid)) {
      const realUrl = await resolveCoverBySid(sid);
      if (realUrl && realUrl !== url) {
        const fixedResult = await tryAll(realUrl);
        if (fixedResult) return fixedResult;
      }
    }

    return null;
  };

  // 硬 deadline：不论内部卡在哪个 fetch，超时一律返回占位图，避免 <img> 转圈几十秒
  const deadline = new Promise<null>((resolve) => setTimeout(() => resolve(null), OVERALL_DEADLINE_MS));
  const result = await Promise.race([work(), deadline]);

  if (result) return result;

  console.error('[image-proxy] 取图失败或超时', url, sid ? `(sid=${sid})` : '');
  return NextResponse.redirect(new URL(PLACEHOLDER, request.url), 307);
}

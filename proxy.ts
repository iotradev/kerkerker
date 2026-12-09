import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { validateAdminSessionToken } from '@/lib/session-token';

/**
 * 边缘缓存策略（Vercel CDN）
 *
 * 页面是动态 SSR（服务端拉外部数据源），Next 默认给 `private, no-store`，
 * 于是每次访问都要跑到 hkg1 函数重新渲染 + 跨境拉数据。这里给 CDN 单独下
 * 一条 `Vercel-CDN-Cache-Control`（Next 不管这个头，不会被覆盖），让边缘
 * 缓存页面外壳，浏览器仍拿 no-store 每次回源确认。
 *
 * 只给公共页面加缓存：/admin、/login、/history 是个人态，一律不缓存。
 * 页面 HTML 不随 UA 变化（移动端判断在客户端做），因此不需要按设备分桶。
 */
const PAGE_S_MAXAGE = 60;
// 发布后旧的 HTML 会指向已下线的 /_next/static chunk（白屏）。swr 拉太长等于把这个窗口
// 延长到 5 分钟，所以压到 60s：最多 2 分钟陈旧，换部署安全。
const PAGE_SWR = 60;
const CACHEABLE_PREFIXES = [
  '/browse',
  '/category',
  '/movie',
  '/drama',
  '/play',
  '/calendar',
  '/search',
  '/shorts',
  '/dailymotion',
];
const PRIVATE_PREFIXES = ['/admin', '/login', '/history', '/api'];

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function isCacheablePage(pathname: string): boolean {
  if (PRIVATE_PREFIXES.some((p) => matchesPrefix(pathname, p))) return false;
  if (pathname === '/') return true;
  return CACHEABLE_PREFIXES.some((p) => matchesPrefix(pathname, p));
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname.startsWith('/admin')) {
    const session = request.cookies.get('admin_session');

    if (!validateAdminSessionToken(session?.value)) {
      const loginUrl = new URL('/login', request.url);
      loginUrl.searchParams.set('redirect', pathname);
      return NextResponse.redirect(loginUrl);
    }
  }

  const response = NextResponse.next();

  if (request.method === 'GET' && isCacheablePage(pathname)) {
    // 带查询参数的页面（/search?q=、/browse/movies?page=2）各自独立成键，
    // 统一用较短的 s-maxage，回源抖动交给 stale-while-revalidate。
    const value = `public, s-maxage=${PAGE_S_MAXAGE}, stale-while-revalidate=${PAGE_SWR}`;
    response.headers.set('Vercel-CDN-Cache-Control', value);
    response.headers.set('CDN-Cache-Control', value);
  }

  return response;
}

export const config = {
  // 只跑页面请求：静态资源与 API 路由不进中间件，省一次边缘调用。
  matcher: [
    '/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:jpg|jpeg|png|gif|webp|svg|ico|mp4|m3u8|txt|xml|json)$).*)',
  ],
};

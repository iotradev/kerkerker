"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import type Artplayer from "artplayer";
import type HlsType from "hls.js";
import { LocalPlayerSettings } from "@/app/api/player-config/route";

// 导入拆分的模块
import type { PlayerError, ErrorType, HlsErrorData } from "@/lib/player/types";
import { checkCorsSupport } from "@/lib/player/cors-check";
import { createHlsConfig } from "@/lib/player/hls-config";
import { PlayerLoading } from "./PlayerLoading";
import { PlayerErrorDisplay } from "./PlayerError";

// 弹幕相关导入
import type { DanmakuItem } from "@/lib/player/danmaku-service";
import { autoLoadDanmaku, loadDanmakuByAnimeId } from "@/lib/player/danmaku-service";
import { Loader2 } from "lucide-react";

interface LocalHlsPlayerProps {
  videoUrl: string;
  title: string;
  settings: LocalPlayerSettings;
  externalDanmaku?: DanmakuItem[];
  selectedAnimeId?: number | null;
  selectedEpisodeNumber?: number | null;
  onDanmakuCountChange?: (count: number) => void;
  onProgress?: (time: number) => void;
  onEnded?: () => void;
  onError?: () => void;
  seekFnRef?: React.MutableRefObject<(delta: number) => void>;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  initialTime?: number;
}

// 常量
const MAX_NETWORK_RETRY = 3;
const MAX_MEDIA_RETRY = 2;
const MAX_KEY_ERROR = 5;

/** 视频中转基址（Cloudflare Worker）。构建期注入，未配置时回退到同源代理。 */
const RELAY_BASE = (process.env.NEXT_PUBLIC_VIDEO_RELAY ?? "").trim().replace(/\/+$/, "");

/**
 * 是否允许回退到 Vercel 函数代理（`/api/video-proxy`）。
 *
 * 默认 **关闭**：分片经 Vercel 函数转发会算 Fast Data Transfer，实测一集 45 分钟
 * 1080p 约 900MB，几部剧就能吃掉 Hobby 的 100GB / 触发 Pro 的超量计费。
 * 关掉后：直连能播就播（绝大多数 CDN 都返回 `Access-Control-Allow-Origin: *`），
 * 直连被跨域挡住就提示换源，一分钱不花。
 * 需要临时兼容某个只能走代理的源时，构建设 `NEXT_PUBLIC_VIDEO_PROXY_FALLBACK=1`。
 */
const VIDEO_PROXY_FALLBACK =
  process.env.NEXT_PUBLIC_VIDEO_PROXY_FALLBACK === "1";

/**
 * 中转不认的主机（CDN 拦 CF 出口 IP）记在 sessionStorage 里，
 * 同一会话内再播同一 CDN 就直接走同源代理，省掉一轮 ~20s 的重试等待。
 */
const RELAY_BLOCKED_KEY = "nv_relay_blocked_hosts";

function relayBlockedHosts(): string[] {
  try {
    const raw = sessionStorage.getItem(RELAY_BLOCKED_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function isRelayBlocked(url: string): boolean {
  try {
    return relayBlockedHosts().includes(new URL(url).host);
  } catch {
    return false;
  }
}

function markRelayBlocked(url: string) {
  try {
    const host = new URL(url).host;
    const list = relayBlockedHosts();
    if (!list.includes(host)) {
      list.push(host);
      sessionStorage.setItem(RELAY_BLOCKED_KEY, JSON.stringify(list));
    }
  } catch {
    // sessionStorage 不可用（隐私模式）时忽略
  }
}

export function LocalHlsPlayer({
  videoUrl,
  title,
  settings,
  externalDanmaku,
  selectedAnimeId,
  selectedEpisodeNumber,
  onDanmakuCountChange,
  onProgress,
  onEnded,
  onError,
  seekFnRef,
  onPrevEpisode,
  onNextEpisode,
  initialTime,
}: LocalHlsPlayerProps) {
  // 状态
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<PlayerError | null>(null);
  const [isClient, setIsClient] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [useDirectPlay, setUseDirectPlay] = useState(true);
  // 代理模式下优先用 CF Worker 中转；Worker 不认识该主机（403）时回退同源代理
  const [useRelay, setUseRelay] = useState(true);
  const [, setPlayMode] = useState<"direct" | "proxy" | "detecting">(
    "detecting"
  );

  // 弹幕状态
  const [danmakuList, setDanmakuList] = useState<DanmakuItem[]>([]);
  const [autoLoadStatus, setAutoLoadStatus] = useState<{
    loading: boolean;
    message: string;
    matchedTitle?: string;
  }>({ loading: false, message: "" });
  const danmakuPluginRef = useRef<ReturnType<
    typeof import("artplayer-plugin-danmuku").default
  > | null>(null);
  const [playerReady, setPlayerReady] = useState(false);

  // Refs
  const containerRef = useRef<HTMLDivElement>(null);
  const artRef = useRef<Artplayer | null>(null);
  const hlsRef = useRef<HlsType | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const networkRetryCount = useRef<number>(0);
  const mediaRetryCount = useRef<number>(0);
  const keyErrorCount = useRef<number>(0);
  const timersRef = useRef<Set<NodeJS.Timeout>>(new Set());

  // 回调 refs
  const onProgressRef = useRef(onProgress);
  const onEndedRef = useRef(onEnded);
  const onErrorRef = useRef(onError);
  const onPrevEpisodeRef = useRef(onPrevEpisode);
  const onNextEpisodeRef = useRef(onNextEpisode);
  const settingsRef = useRef(settings);
  const videoUrlRef = useRef(videoUrl);
  const initialTimeRef = useRef(initialTime);
  const showPrevBtn = !!onPrevEpisode;
  const showNextBtn = !!onNextEpisode;

  // 更新回调 ref（每次渲染同步最新值）
  useEffect(() => {
    onProgressRef.current = onProgress;
    onEndedRef.current = onEnded;
    onErrorRef.current = onError;
    onPrevEpisodeRef.current = onPrevEpisode;
    onNextEpisodeRef.current = onNextEpisode;
    settingsRef.current = settings;
    videoUrlRef.current = videoUrl;
    initialTimeRef.current = initialTime;
  });

  // 确保在客户端执行
  useEffect(() => {
    setIsClient(true);
  }, []);

  // 获取代理后的URL
  const getProxiedUrl = useCallback(
    (url: string) => {
      if (!url) return "";
      if (url.startsWith("/api/video-proxy/")) return url;
      // 直连优先；代理兜底默认关闭（见 VIDEO_PROXY_FALLBACK 注释）
      if (useDirectPlay || !VIDEO_PROXY_FALLBACK) return url;
      // 代理模式优先走 Cloudflare Worker 中转（NEXT_PUBLIC_VIDEO_RELAY）：
      // 视频分段经 Vercel 函数转发既慢（每段 ~1s）又要算 Fast Origin Transfer。
      if (RELAY_BASE && useRelay && !isRelayBlocked(url))
        return `${RELAY_BASE}/?url=${encodeURIComponent(url)}`;
      return `/api/video-proxy/${encodeURIComponent(url)}`;
    },
    [useDirectPlay, useRelay]
  );

  // 设置错误状态
  const setPlayerError = useCallback(
    (type: ErrorType, message: string, canRetry: boolean = false) => {
      if (!isMountedRef.current) return;
      setError({ type, message, canRetry });
      setIsLoading(false);
      if (!canRetry) {
        onErrorRef.current?.();
      }
    },
    []
  );

  // 重试播放
  const handleRetry = useCallback(() => {
    setError(null);
    setIsLoading(true);
    setRetryCount((prev) => prev + 1);
    networkRetryCount.current = 0;
    mediaRetryCount.current = 0;
    keyErrorCount.current = 0;
  }, []);

  // 清理播放器实例
  const cleanupPlayer = useCallback(() => {
    timersRef.current.forEach((timer) => clearTimeout(timer));
    timersRef.current.clear();

    if (hlsRef.current) {
      try {
        hlsRef.current.stopLoad();
        hlsRef.current.detachMedia();
        hlsRef.current.destroy();
      } catch {
        // 忽略清理错误
      }
      hlsRef.current = null;
    }

    if (artRef.current) {
      try {
        const videoElement = artRef.current.video;
        artRef.current.destroy();
        if (videoElement) {
          videoElement.pause();
          videoElement.src = "";
          videoElement.load();
          videoElement.removeAttribute("src");
        }
      } catch {
        // 忽略清理错误
      }
      artRef.current = null;
    }
  }, []);

  // 初始化播放器
  useEffect(() => {
    if (!isClient || !containerRef.current || !videoUrl) return;

    // 重置挂载状态（effect 重新执行时）
    isMountedRef.current = true;
    setPlayerReady(false);

    const initPlayer = async () => {
      try {
        setPlayMode(useDirectPlay ? "direct" : "proxy");
        console.log(
          `🎬 开始播放: ${useDirectPlay ? "⚡直接播放模式" : "🔄代理模式"}`
        );

        // CORS 检测
        if (useDirectPlay) {
          console.log("🔍 检测视频源 CORS 支持...");
          const corsResult = await checkCorsSupport(videoUrl);

          if (!isMountedRef.current) return;

          if (!corsResult.success) {
            if (corsResult.reason === "cors") {
              if (!VIDEO_PROXY_FALLBACK) {
                // 代理兜底已关（会烧 Vercel 流量），探测失败也继续直连试试，
                // 真正失败时 HLS 的错误分支会给出换源提示。
                console.log("⚠️ CORS 预检失败，但未启用代理兜底，继续直连尝试");
              } else {
                console.log("⚠️ CORS 不支持，切换到代理模式");
                setUseDirectPlay(false);
                setPlayMode("proxy");
                setRetryCount((prev) => prev + 1);
                return;
              }
            } else if (corsResult.reason === "expired") {
              console.log(
                `⚠️ 视频源返回 HTTP ${corsResult.code}，可能是链接过期`
              );
            } else {
              console.log("⚠️ 网络检测失败，继续尝试播放...");
            }
          } else {
            console.log("✅ CORS 支持，继续直接播放");
          }
        }

        // 动态导入
        const [ArtplayerModule, HlsModule, DanmukuModule] = await Promise.all([
          import("artplayer"),
          import("hls.js"),
          import("artplayer-plugin-danmuku"),
        ]);

        if (!isMountedRef.current || !containerRef.current) {
          console.log("⚠️ 组件已卸载或容器不存在，取消初始化");
          return;
        }

        const Artplayer = ArtplayerModule.default;
        const Hls = HlsModule.default;
        const artplayerPluginDanmuku = DanmukuModule.default;

        // 清理旧实例
        cleanupPlayer();

        // 创建 HLS 配置
        const hlsConfig = createHlsConfig(Hls);

        // 创建弹幕插件实例
        const danmakuPlugin = artplayerPluginDanmuku({
          danmuku: [],
          // 以下为非必填
          speed: 5, // 弹幕持续时间，范围在[1 ~ 10]
          margin: [10, "20%"], // 弹幕上下边距 [top, bottom]
          opacity: 1, // 弹幕透明度，范围在[0 ~ 1]
          color: "#FFFFFF", // 默认弹幕颜色，可以被单独弹幕项覆盖
          mode: 0, // 默认弹幕模式: 0: 滚动，1: 顶部，2: 底部
          modes: [0, 1, 2], // 弹幕可见的模式
          fontSize: 24, // 弹幕字体大小（像素）
          antiOverlap: true, // 弹幕是否防重叠
          synchronousPlayback: true, // 是否同步播放速度
          mount: undefined, // 弹幕发射器挂载点, 默认为播放器控制栏中部
          heatmap: false, // 是否开启热力图
          width: 512, // 当播放器宽度小于此值时，弹幕发射器置于播放器底部
          points: [], // 热力图数据
          filter: (danmu) => danmu.text.length <= 100, // 弹幕载入前的过滤器
          beforeVisible: () => true, // 弹幕显示前的过滤器，返回 true 则可以发送
          visible: true, // 弹幕层是否可见
          emitter: true, // 是否开启弹幕发射器
          maxLength: 200, // 弹幕输入框最大长度, 范围在[1 ~ 1000]
          lockTime: 5, // 输入框锁定时间，范围在[1 ~ 60]
          theme: "dark", // 弹幕主题，支持 dark 和 light，只在自定义挂载时生效
          COLOR: ["#FFFFFF", "#FE0302", "#FFAA02", "#FFD302", "#A0EE00", "#00CD00", "#019899", "#4266BE", "#CC0273"],

          // 手动发送弹幕前的过滤器，返回 true 则可以发送
          beforeEmit: () => Promise.resolve(true),
        } as Parameters<typeof artplayerPluginDanmuku>[0]);
        danmakuPluginRef.current = danmakuPlugin;

        // 检测 HLS.js 是否支持（iOS Safari 不支持 MSE，使用原生 HLS 播放）
        const hlsSupported = Hls.isSupported();
        const playerUrl = getProxiedUrl(videoUrl);

        // 创建 ArtPlayer 实例
        const art = new Artplayer({
          container: containerRef.current,
          url: playerUrl,
          type: "m3u8",
          volume: 0.8,
          isLive: false,
          muted: false,
          autoplay: false,
          pip: true,
          autoSize: false,
          autoMini: true,
          screenshot: true,
          setting: true,
          loop: true,
          flip: true,
          playbackRate: true,
          aspectRatio: true,
          fullscreen: true,
          fullscreenWeb: false,
          subtitleOffset: true,
          miniProgressBar: true,
          mutex: true,
          backdrop: true,
          playsInline: true,
          autoPlayback: true,
          airplay: true,
          theme: settingsRef.current.theme || "#ef4444",
          lang: navigator.language.toLowerCase(),
          lock: false,
          fastForward: true,
          autoOrientation: true,
          moreVideoAttr: {
            crossOrigin: "anonymous",
          },
          customType: {
            m3u8: (video: HTMLVideoElement, url: string) => {
              if (!isMountedRef.current) return;

              if (hlsSupported) {
                // Chrome/Firefox/Android: 使用 HLS.js
                if (hlsRef.current) {
                  hlsRef.current.destroy();
                  hlsRef.current = null;
                }
                const hls = new Hls(hlsConfig);
                hlsRef.current = hls;

                hls.loadSource(url);
                hls.attachMedia(video);

                // Manifest 加载完成
                hls.on(Hls.Events.MANIFEST_PARSED, () => {
                  if (
                    isMountedRef.current &&
                    video &&
                    document.contains(video)
                  ) {
                    video.play().catch((e) => {
                      if (e.name === "NotAllowedError") {
                        console.log(
                          "⏸️ 自动播放被阻止，请点击播放按钮开始播放"
                        );
                      } else if (
                        e.name !== "AbortError" &&
                        process.env.NODE_ENV === "development"
                      ) {
                        console.log("[Autoplay Failed]", e);
                      }
                    });
                  }
                });

                // 错误处理
                hls.on(
                  Hls.Events.ERROR,
                  async (_event: string, data: HlsErrorData) => {
                    handleHlsError(
                      data,
                      hls,
                      Hls,
                      useDirectPlay,
                      setUseDirectPlay,
                      useRelay,
                      setUseRelay,
                      setPlayMode,
                      setRetryCount,
                      setPlayerError
                    );
                  }
                );
              } else {
                // iOS Safari: 使用原生 HLS 播放
                video.src = url;
                video.play().catch((e) => {
                  if (e.name !== "AbortError") {
                    console.log("[Native Play Failed]", e);
                  }
                });
              }
            },
          },
          settings: [
            {
              name: "playbackRate",
              html: "播放速度",
              selector: [
                { html: "0.5x", value: 0.5 },
                { html: "0.75x", value: 0.75 },
                { html: "正常", value: 1, default: true },
                { html: "1.25x", value: 1.25 },
                { html: "1.5x", value: 1.5 },
                { html: "2x", value: 2 },
              ],
              onSelect: function (item) {
                if (art && "value" in item && typeof item.value === "number") {
                  art.playbackRate = item.value;
                }
              },
            },
          ],
          plugins: [danmakuPlugin],
        });

        artRef.current = art;

        // 暴露 seek 接口给父组件，避免直接操作 video DOM 导致闪烁
        if (seekFnRef) {
          seekFnRef.current = (delta: number) => {
            if (artRef.current) {
              if (delta > 0) {
                artRef.current.forward = delta;
              } else {
                artRef.current.backward = Math.abs(delta);
              }
            }
          };
        }

        // 事件监听
        art.on("ready", () => {
          setIsLoading(false);
          setPlayerReady(true);

          // 添加上一集/下一集控制按钮（通过 ref 避免闭包过期）
          if (onPrevEpisodeRef.current) {
            art.controls.add({
              name: "prev-episode",
              html: `
                <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="15 18 9 12 15 6" />
                  <line x1="9" y1="6" x2="9" y2="18" stroke-width="3" />
                </svg>
              `,
              position: "left",
              index: 1,
              tooltip: "上一集",
              click: () => onPrevEpisodeRef.current?.(),
            });
          }
          if (onNextEpisodeRef.current) {
            art.controls.add({
              name: "next-episode",
              html: `
                <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="9 18 15 12 9 6" />
                  <line x1="15" y1="6" x2="15" y2="18" stroke-width="3" />
                </svg>
              `,
              position: "left",
              index: 2,
              tooltip: "下一集",
              click: () => onNextEpisodeRef.current?.(),
            });
          }
        });

        art.on("video:loadedmetadata", () => {
          setIsLoading(false);

          // 优先使用稳定 key 传入的 initialTime，其次用 URL 作为 key 的旧进度
          const it = initialTimeRef.current;
          if (it && it > 10 && it < art.duration - 10) {
            art.currentTime = it;
          } else if (settingsRef.current.autoSaveProgress) {
            const saved = localStorage.getItem(
              `video_progress_${videoUrlRef.current}`
            );
            if (saved) {
              try {
                const progress = JSON.parse(saved);
                if (progress.time > 10 && progress.time < art.duration - 10) {
                  art.currentTime = progress.time;
                }
              } catch {
                // 忽略解析错误
              }
            }
          }
        });

        art.on("video:timeupdate", () => {
          const currentTime = art.currentTime;
          onProgressRef.current?.(currentTime);

          const currentSettings = settingsRef.current;
          if (
            currentSettings.autoSaveProgress &&
            Math.floor(currentTime) % currentSettings.progressSaveInterval === 0
          ) {
            localStorage.setItem(
              `video_progress_${videoUrlRef.current}`,
              JSON.stringify({ time: currentTime, timestamp: Date.now() })
            );
          }
        });

        art.on("video:ended", () => {
          if (settingsRef.current.autoSaveProgress) {
            localStorage.removeItem(`video_progress_${videoUrlRef.current}`);
          }
          onEndedRef.current?.();
        });

        art.on("video:error", (err: Error) => {
          console.log("[Video Error]", err);
          setPlayerError("media", "视频播放失败", false);
        });
      } catch (err) {
        console.log("[Player Init Failed]", err);
        setPlayerError("unknown", "播放器加载失败，请刷新重试", true);
      }
    };

    initPlayer();

    return () => {
      isMountedRef.current = false;
      if (seekFnRef) {
        seekFnRef.current = () => {};
      }
      cleanupPlayer();
    };
  }, [
    isClient,
    retryCount,
    setPlayerError,
    cleanupPlayer,
  ]);

  // 切换视频源（不销毁播放器，保持全屏状态）
  useEffect(() => {
    if (!artRef.current || !videoUrl) return;
    const newUrl = getProxiedUrl(videoUrl);
    if (artRef.current.url !== newUrl) {
      setIsLoading(true);
      setError(null);
      artRef.current.switchUrl(newUrl);
    }
  }, [videoUrl, getProxiedUrl]);

  // 切集时自动重新加载弹幕
  useEffect(() => {
    if (!title || !playerReady || !artRef.current) return;

    const plugin = artRef.current.plugins.artplayerPluginDanmuku as any;
    if (!plugin) return;

    // 清空当前弹幕
    plugin.config({ danmuku: [] });
    plugin.load();

    setAutoLoadStatus({ loading: true, message: "正在自动匹配弹幕..." });

    // 优先使用用户手动选择的弹幕源
    const loadFn = selectedAnimeId
      ? (() => {
          // 从标题提取集数，如 "进击的巨人 - 第5集" → 5
          const epMatch = title.match(/第(\d+)集/);
          const epNum = epMatch ? parseInt(epMatch[1]) : (selectedEpisodeNumber ?? 1);
          return loadDanmakuByAnimeId(selectedAnimeId, epNum);
        })()
      : autoLoadDanmaku(title);

    loadFn.then((result) => {
      if (!artRef.current) return;

      if (result.success && result.danmaku.length > 0) {
        setDanmakuList(result.danmaku);
        setAutoLoadStatus({
          loading: false,
          message: result.message,
          matchedTitle: result.matchedTitle,
        });

        plugin.config({ danmuku: result.danmaku });
        plugin.load();
        console.log(`🎯 自动加载 ${result.danmaku.length} 条弹幕`);

        setTimeout(() => {
          setAutoLoadStatus({ loading: false, message: "" });
        }, 3000);
      } else {
        setAutoLoadStatus({ loading: false, message: result.message });
        setTimeout(() => {
          setAutoLoadStatus({ loading: false, message: "" });
        }, 5000);
      }
    });
  }, [title, playerReady, selectedAnimeId, selectedEpisodeNumber]);

  // HLS 错误处理函数
  function handleHlsError(
    data: HlsErrorData,
    hls: HlsType,
    Hls: any,
    useDirectPlay: boolean,
    setUseDirectPlay: (v: boolean) => void,
    useRelay: boolean,
    setUseRelay: (v: boolean) => void,
    setPlayMode: (v: "direct" | "proxy" | "detecting") => void,
    setRetryCount: (fn: (prev: number) => number) => void,
    setPlayerError: (
      type: ErrorType,
      message: string,
      canRetry: boolean
    ) => void
  ) {
    // 密钥错误
    if (data.details === "keyLoadError" || data.details === "keyLoadTimeOut") {
      keyErrorCount.current++;
      if (keyErrorCount.current > MAX_KEY_ERROR) {
        const errorMsg =
          data.response?.code === 404
            ? "视频加密密钥不存在（404），无法播放此视频"
            : "视频加密密钥加载失败，无法播放";
        setPlayerError("key", errorMsg, false);
        hls.stopLoad();
      }
      return;
    }

    // 清单错误
    if (data.details === "manifestLoadError") {
      const is404 = data.response?.code === 404;
      const is403 = data.response?.code === 403;
      const statusCode = data.response?.code;

      if (useDirectPlay && !is404 && !is403 && !statusCode) {
        // 直连被跨域挡住（CDN 没给 ACAO / 预检失败）。
        // 默认不回退 Vercel 代理 —— 那是按 GB 计费的，改用提示换源。
        if (!VIDEO_PROXY_FALLBACK) {
          setPlayerError(
            "manifest",
            "当前线路不允许跨域直连，请返回换一个播放源",
            false
          );
          return;
        }
        console.log("🔄 直接播放失败（可能是CORS），切换到代理模式...");
        setUseDirectPlay(false);
        setPlayMode("proxy");
        setRetryCount((prev) => prev + 1);
        return;
      }

      // 代理模式：CF Worker 中转不认这个主机（403）或取流失败时，回退同源代理
      if (!useDirectPlay && RELAY_BASE && useRelay && !is404) {
        console.log("🔄 中转 Worker 取不到该 CDN，回退同源代理（本会话记住该主机）...");
        markRelayBlocked(videoUrlRef.current || "");
        setUseRelay(false);
        setRetryCount((prev) => prev + 1);
        return;
      }

      let errorMsg: string;
      let canRetry = false;

      if (is404) {
        errorMsg = "视频文件不存在（404）";
      } else if (is403) {
        errorMsg = "视频链接已过期或无效（403），请返回重新选择";
      } else if (statusCode) {
        errorMsg = `视频清单加载失败 (HTTP ${statusCode})`;
        canRetry = true;
      } else {
        errorMsg = "视频清单加载失败，请检查网络连接";
        canRetry = true;
      }

      setPlayerError("manifest", errorMsg, canRetry);
      return;
    }

    // 片段错误
    if (data.details === "fragLoadError" && data.response?.code === 404) {
      setPlayerError(
        "fragment",
        "视频片段不存在（404），该视频可能已损坏",
        false
      );
      return;
    }

    // 致命错误
    if (data.fatal) {
      switch (data.type) {
        case Hls.ErrorTypes.NETWORK_ERROR:
          networkRetryCount.current++;
          if (networkRetryCount.current > MAX_NETWORK_RETRY) {
            const errorMsg =
              data.response?.code === 404
                ? "视频资源不存在（404）"
                : "网络连接失败，请检查网络连接";
            setPlayerError("network", errorMsg, true);
            hls.stopLoad();
          } else {
            const timer = setTimeout(() => {
              if (isMountedRef.current && hlsRef.current) {
                hls.startLoad();
              }
              timersRef.current.delete(timer);
            }, 1000 * networkRetryCount.current);
            timersRef.current.add(timer);
          }
          break;

        case Hls.ErrorTypes.MEDIA_ERROR:
          mediaRetryCount.current++;
          if (mediaRetryCount.current > MAX_MEDIA_RETRY) {
            setPlayerError("media", "视频格式错误或编码不支持", false);
            hls.stopLoad();
          } else {
            const timer = setTimeout(() => {
              if (isMountedRef.current && hlsRef.current) {
                hls.recoverMediaError();
              }
              timersRef.current.delete(timer);
            }, 500);
            timersRef.current.add(timer);
          }
          break;

        default:
          setPlayerError(
            "unknown",
            `视频加载失败: ${data.details || "未知错误"}`,
            true
          );
          break;
      }
    }
  }

  // 处理弹幕加载 - 必须在早期返回之前定义以遵守Hooks规则
  const handleDanmakuLoad = useCallback(
    (danmaku: DanmakuItem[]) => {
      setDanmakuList(danmaku);
      onDanmakuCountChange?.(danmaku.length);
      if (artRef.current && danmakuPluginRef.current) {
        // 清空现有弹幕并加载新弹幕
        const plugin = artRef.current.plugins.artplayerPluginDanmuku as any;
        if (plugin) {
          plugin.config({ danmuku: danmaku });
          plugin.load();
          console.log(`🎯 已加载 ${danmaku.length} 条弹幕`);
        }
      }
    },
    [onDanmakuCountChange]
  );

  // 响应外部弹幕数据变化
  useEffect(() => {
    if (externalDanmaku && externalDanmaku.length > 0) {
      handleDanmakuLoad(externalDanmaku);
    }
  }, [externalDanmaku, handleDanmakuLoad]);

  if (!isClient) {
    return (
      <div className="relative w-full h-full bg-black flex items-center justify-center">
        <div className="text-white">初始化播放器...</div>
      </div>
    );
  }

  return (
    <div className="relative w-full h-full bg-black">
      <div ref={containerRef} className="w-full h-full" />

      {/* 上一集/下一集覆盖按钮（独立于 Artplayer 控制栏，始终可见） */}
      {showPrevBtn && !isLoading && !error && (
        <button
          onClick={() => onPrevEpisode?.()}
          className="absolute left-0 top-0 bottom-0 w-16 md:w-20 z-40 flex items-center justify-start pl-2 group cursor-pointer"
          aria-label="上一集"
        >
          <div className="w-10 h-10 md:w-12 md:h-12 rounded-full bg-black/40 backdrop-blur-sm flex items-center justify-center opacity-0 group-hover:opacity-100 group-hover:bg-black/60 transition-all duration-200 hover:scale-110">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </div>
        </button>
      )}
      {showNextBtn && !isLoading && !error && (
        <button
          onClick={() => onNextEpisode?.()}
          className="absolute right-0 top-0 bottom-0 w-16 md:w-20 z-40 flex items-center justify-end pr-2 group cursor-pointer"
          aria-label="下一集"
        >
          <div className="w-10 h-10 md:w-12 md:h-12 rounded-full bg-black/40 backdrop-blur-sm flex items-center justify-center opacity-0 group-hover:opacity-100 group-hover:bg-black/60 transition-all duration-200 hover:scale-110">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </div>
        </button>
      )}

      {/* 自动加载弹幕状态提示 */}
      {autoLoadStatus.loading && autoLoadStatus.message && (
        <div className="absolute top-3 right-3 z-40">
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-xs backdrop-blur-sm border bg-black/70 border-white/20 text-white/90">
            <Loader2 size={12} className="animate-spin text-white/70" />
            <span>{autoLoadStatus.message}</span>
          </div>
        </div>
      )}

      {isLoading && <PlayerLoading />}
      {error && (
        <PlayerErrorDisplay
          error={error}
          retryCount={retryCount}
          onRetry={handleRetry}
          onReload={() => window.location.reload()}
        />
      )}
    </div>
  );
}

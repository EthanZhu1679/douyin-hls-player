// ==UserScript==
// @name         抖音直播 HLS 备用播放器
// @namespace    local.dyplayer
// @version      2.7.0
// @description  只在抖音原生播放器无法播放时，原地替换为 HLS 直连播放器；自动测速选清晰度，自带底部操作栏。仅在直播页挂钩 fetch/XHR 读取流地址，正常直播间不改动页面。
// @author       EthanZhu1679
// @match        https://live.douyin.com/*
// @match        https://www.douyin.com/*
// @run-at       document-start
// @grant        none
// @license      MIT
// @homepageURL  https://github.com/EthanZhu1679/douyin-hls-player
// @supportURL   https://github.com/EthanZhu1679/douyin-hls-player/issues
// @downloadURL  https://raw.githubusercontent.com/EthanZhu1679/douyin-hls-player/main/douyin-hls-player.user.js
// @updateURL    https://raw.githubusercontent.com/EthanZhu1679/douyin-hls-player/main/douyin-hls-player.user.js
// @require      https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js
// ==/UserScript==

(function () {
  'use strict';

  const TAG = '[DY-HLS]';
  const log = function () {
    try { console.log.apply(console, ['%c' + TAG, 'color:#0aa;font-weight:bold'].concat([].slice.call(arguments))); } catch (e) {}
  };

  // 抖音直播真实清晰度：sdk_key 与旧版 hls_pull_url_map 的对应关系
  //   ld → SD1（标清）、sd → SD2（高清）、hd → HD1（超清）、
  //   uhd/origin → FULL_HD1（最高档，房间同时有蓝光和原画时 FULL_HD1 是蓝光 uhd）
  const SDK_LABEL = { ld: '标清', sd: '高清', hd: '超清', uhd: '蓝光', origin: '原画' };
  const LEGACY_LABEL = { SD1: '标清', SD2: '高清', HD1: '超清', FULL_HD1: '蓝光' };
  const DEFAULT_MBPS = { SD1: 1.0, SD2: 2.0, HD1: 4.0, FULL_HD1: 6.0, ld: 1.0, sd: 2.0, hd: 4.0, uhd: 6.0, origin: 8.0 };
  const HLS_VERSION = '1.5.17';
  const MAX_MEASURE_BYTES = 524288;

  function legacyKeyFor(sdkKey, hasUhd) {
    if (sdkKey === 'ld') return 'SD1';
    if (sdkKey === 'sd') return 'SD2';
    if (sdkKey === 'hd') return 'HD1';
    if (sdkKey === 'uhd') return 'FULL_HD1';
    if (sdkKey === 'origin') return hasUhd ? '' : 'FULL_HD1';
    return '';
  }

  // 按真实清晰度生成选项（从高到低）；只要真实存在的档位
  function buildStreams(hls, legacyKeys, qualities, sdkHls) {
    const out = [];
    if (qualities && qualities.length) {
      const qs = qualities.filter(function (q) { return q && q.sdk_key && !q.disable; })
        .slice().sort(function (a, b) { return (b.level || 0) - (a.level || 0); });
      const hasUhd = qs.some(function (q) { return q.sdk_key === 'uhd'; });
      const usedLegacy = {};
      qs.forEach(function (q) {
        const sk = q.sdk_key;
        let url = sdkHls && sdkHls[sk] && sdkHls[sk].url ? sdkHls[sk].url : '';
        let mbps = q.v_bit_rate > 0 ? q.v_bit_rate / 1e6 : 0;
        if (!mbps && sdkHls && sdkHls[sk] && sdkHls[sk].mbps) mbps = sdkHls[sk].mbps;
        if (!url) {
          const lk = legacyKeyFor(sk, hasUhd);
          if (lk && hls[lk] && !usedLegacy[lk]) { url = hls[lk]; usedLegacy[lk] = true; }
        }
        if (!url || !/^https?:\/\//.test(url)) return;
        if (!mbps) mbps = DEFAULT_MBPS[sk] || 2.0;
        out.push({
          key: sk,
          label: q.name || SDK_LABEL[sk] || sk,
          url: url,
          mbps: mbps,
          level: q.level || 0
        });
      });
      if (out.length) return out;
    }
    // 拿不到 qualities 时退回旧版字段，但映射和顺序按真实档位修正
    const order = ['FULL_HD1', 'HD1', 'SD2', 'SD1'];
    legacyKeys.forEach(function (k) { if (order.indexOf(k) === -1) order.push(k); });
    order.forEach(function (k) {
      if (!hls[k] || !/^https?:\/\//.test(hls[k])) return;
      out.push({
        key: k,
        label: LEGACY_LABEL[k] || k,
        url: hls[k],
        mbps: DEFAULT_MBPS[k] || 2.0,
        level: 0
      });
    });
    return out;
  }

  function parseStreamData(sd) {
    let d = sd;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { return null; } }
    if (!d || typeof d !== 'object') return null;
    const data = d.data || d;
    if (!data || typeof data !== 'object') return null;
    const out = {};
    Object.keys(data).forEach(function (sk) {
      const v = data[sk];
      const main = v && v.main;
      const hls = main && main.hls;
      if (typeof hls !== 'string' || !/^https?:\/\//.test(hls)) return;
      let mbps = 0;
      try {
        const sp = JSON.parse(main.sdk_params || '{}');
        if (sp && sp.vbitrate > 0) mbps = sp.vbitrate / 1e6;
      } catch (e) {}
      out[sk] = { url: hls, mbps: mbps };
    });
    return Object.keys(out).length ? out : null;
  }

  const state = {
    href: location.href,
    gen: 0,
    room: null,
    healthy: false,
    activated: false,
    orig: null,
    container: null,
    sawAt: 0,
    videoEl: null,
    videoAt: 0,
    htmlTried: false,
    decodeFails: 0,
    idlePaused: false,
    idlePopup: null,
    stage: null,
    overlay: null,
    listeners: [],
    video: null,
    hls: null,
    ui: null,
    playBtn: null,
    lastKey: '',
    lastVolume: 1,
    hidden: [],
    styleSaves: [],
    nativeOrig: [],
    timers: [],
    hideTimer: 0,
    tidyTimer: 0,
    lastTidy: 0,
    tidyDirty: true,
    observer: null,
    measureAbort: null,
    measureSeq: 0,
    healthyBadAt: 0,
    nativeLastTime: 0,
    nativeProgressAt: 0
  };

  /* ================= 从页面数据里找流地址 ================= */

  function roomIdOf(obj) {
    try {
      if (!obj || typeof obj !== 'object') return '';
      const owner = obj.owner && typeof obj.owner === 'object' ? obj.owner : null;
      const cands = [obj.web_rid, obj.room_id_str, obj.room_id, obj.roomId,
        owner && owner.web_rid, owner && owner.room_id_str];
      for (let i = 0; i < cands.length; i++) {
        if (cands[i] !== undefined && cands[i] !== null && /^\d+$/.test(String(cands[i]))) {
          return String(cands[i]);
        }
      }
    } catch (e) {}
    return '';
  }

  function findRoomData(root) {
    const res = { node: null, qualities: null, sdkHls: null, roomId: '' };
    const stack = [[root, 0]];
    let guard = 0;
    while (stack.length && guard++ < 60000) {
      const it = stack.pop();
      const node = it[0], d = it[1];
      if (!node || typeof node !== 'object' || d > 18) continue;
      if (!res.node && (node.flv_pull_url || node.hls_pull_url_map)) {
        res.node = node;
        res.roomId = roomIdOf(node);
      }
      if (!res.qualities && Array.isArray(node.qualities) &&
          node.qualities.some(function (q) { return q && q.sdk_key; })) {
        res.qualities = node.qualities;
      }
      if (!res.sdkHls && node.stream_data) {
        const parsed = parseStreamData(node.stream_data);
        if (parsed) res.sdkHls = parsed;
      }
      if (res.node && res.qualities && res.sdkHls) break;
      for (const k in node) {
        if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
        const v = node[k];
        if (v && typeof v === 'object') stack.push([v, d + 1]);
      }
    }
    return res;
  }

  function tryParse(t) {
    try { return JSON.parse(t); } catch (e) { return null; }
  }

  function extractByRegex(text) {
    const t = text.replace(/&quot;/g, '"').replace(/\\+"/g, '"')
      .replace(/\\+u0026/gi, '&').replace(/\\+u002F/gi, '/')
      .replace(/\\\//g, '/');
    const q = 'FULL_HD1|HD1|SD1|SD2|ORIGIN';
    const flv = {}, hls = {};
    let m;
    const reFlv = new RegExp('"(' + q + ')":"(https?://[^"]+?\\.flv[^"]*)"', 'g');
    while ((m = reFlv.exec(t)) && Object.keys(flv).length < 8) {
      if (!flv[m[1]]) flv[m[1]] = m[2];
    }
    const reHls = new RegExp('"(' + q + ')":"(https?://[^"]+?\\.m3u8[^"]*)"', 'g');
    while ((m = reHls.exec(t)) && Object.keys(hls).length < 8) {
      if (!hls[m[1]]) hls[m[1]] = m[2];
    }
    if (!Object.keys(flv).length && !Object.keys(hls).length) return null;
    let qualities = null;
    try {
      const mq = /"qualities"\s*:\s*(\[(?:\{[^{}]*\}\s*,?\s*)+\])/.exec(t);
      if (mq) {
        const arr = JSON.parse(mq[1]);
        if (Array.isArray(arr)) qualities = arr;
      }
    } catch (e) {}
    return { flv_pull_url: flv, hls_pull_url_map: hls, __qualities: qualities };
  }

  function currentRoomId() {
    try {
      if (location.hostname === 'live.douyin.com') {
        const m = location.pathname.match(/^\/(\d+)/);
        if (m) return m[1];
      } else {
        const m = location.pathname.match(/\/root\/live\/(\d+)/);
        if (m) return m[1];
      }
      const q = new URLSearchParams(location.search).get('web_rid');
      return q && /^\d+$/.test(q) ? q : '';
    } catch (e) { return ''; }
  }

  function setRoom(node, src, meta) {
    if (state.room) return; // 房间数据已锁定，不再被后续响应覆盖
    if (!isLivePage()) return;
    const hls = (node && node.hls_pull_url_map) || {};
    const keys = Object.keys(hls).filter(function (k) {
      return typeof hls[k] === 'string' && /^https?:\/\//.test(hls[k]);
    });
    if (!keys.length) return;
    meta = meta || {};
    const wantId = currentRoomId();
    const gotId = meta.roomId || roomIdOf(node) || '';
    if (wantId && gotId && wantId !== gotId) return; // 不是当前房间的数据
    const qualities = meta.qualities || (node && node.__qualities) || null;
    const streams = buildStreams(hls, keys, qualities, meta.sdkHls || null);
    if (!streams.length) return;
    const byKey = {};
    streams.forEach(function (s) { byKey[s.key] = s; });
    state.room = { hls: hls, streams: streams, byKey: byKey, roomId: gotId || wantId || '' };
    log('已获取清晰度（' + src + '）：' + streams.map(function (s) {
      return s.label + '(' + s.key + ')';
    }).join(', '));
  }

  function takeFromText(text, src) {
    if (state.room || !isLivePage()) return;
    if (!text || (text.indexOf('flv_pull_url') === -1 && text.indexOf('hls_pull_url_map') === -1)) return;
    const info = tryParse(text);
    if (info) {
      const rd = findRoomData(info);
      if (rd.node) {
        setRoom(rd.node, src, { qualities: rd.qualities, sdkHls: rd.sdkHls, roomId: rd.roomId });
        return;
      }
    }
    const n2 = extractByRegex(text);
    if (n2) setRoom(n2, src + '/文本');
  }

  function scanInline() {
    if (!isLivePage()) return;
    try {
      const scripts = document.querySelectorAll('script');
      for (let i = 0; i < scripts.length; i++) {
        if (state.room) return;
        const t = scripts[i].textContent || '';
        if (t.indexOf('flv_pull_url') === -1 && t.indexOf('hls_pull_url_map') === -1) continue;
        takeFromText(t, '内联');
      }
    } catch (e) {}
  }

  /* ================= 钩子 ================= */

  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function (input) {
      const p = origFetch.apply(this, arguments);
      try {
        if (!isLivePage()) return p;
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (/room|webcast|live/i.test(url)) {
          const hrefAt = location.href;
          p.then(function (r) {
            try {
              if (!isLivePage() || location.href !== hrefAt || state.room) return;
              const ct = r.headers.get('content-type') || '';
              if (!ct || !/json|text/i.test(ct)) return;
              r.clone().text().then(function (t) {
                if (!isLivePage() || location.href !== hrefAt) return;
                takeFromText(t, 'fetch');
              }).catch(function () {});
            } catch (e) {}
          }).catch(function () {});
        }
      } catch (e) {}
      return p;
    };
  }

  if (window.XMLHttpRequest) {
    const origOpen = window.XMLHttpRequest.prototype.open;
    const origSend = window.XMLHttpRequest.prototype.send;
    window.XMLHttpRequest.prototype.open = function (m, u) {
      try { this.__dyHlsUrl = u; this.__dyHlsHref = location.href; } catch (e) {}
      return origOpen.apply(this, arguments);
    };
    window.XMLHttpRequest.prototype.send = function () {
      const xhr = this;
      try {
        if (!isLivePage()) return origSend.apply(this, arguments);
        xhr.addEventListener('load', function () {
          try {
            const hrefAt = xhr.__dyHlsHref || '';
            if (!isLivePage() || (hrefAt && location.href !== hrefAt) || state.room) return;
            const url = xhr.__dyHlsUrl || '';
            if (!/room|webcast|live|enter/i.test(url)) return;
            const ct = xhr.getResponseHeader('content-type') || '';
            if (!ct || !/json|text/i.test(ct)) return;
            takeFromText(xhr.responseText || '', 'xhr');
          } catch (e) {}
        });
      } catch (e) {}
      return origSend.apply(this, arguments);
    };
  }

  /* ================= 健康检测 ================= */

  function isLivePage() {
    try {
      if (location.hostname === 'live.douyin.com') return /^\/\d+/.test(location.pathname);
      return /\/root\/live\//.test(location.pathname);
    } catch (e) { return false; }
  }

  // 判断原生播放器是否真的出画面了。
  // 注意：抖音可能把 <video> 设成 display:none，改用 canvas 渲染，
  // 此时 getBoundingClientRect 是 0x0，但 videoWidth 仍然大于 0。
  function nativeHasPicture(v) {
    try {
      if (!v || v.error) return false;
      return v.videoWidth > 0 && v.videoHeight > 0;
    } catch (e) { return false; }
  }

  // 找播放器：先找抖音播放器里的 <video>（不论是否被隐藏），
  // 真没有 video 时再从「直播加载中」遮罩向上找播放器容器。
  function findPlayer() {
    let v = null;
    try {
      const cands = document.querySelectorAll('video');
      let bestIn = null, bestArea = -1, blobV = null;
      for (let i = 0; i < cands.length; i++) {
        const el = cands[i];
        if (el.__dyHlsOwn) continue;
        const src = el.currentSrc || el.src || '';
        const inPlayer = !!el.closest('.douyin-player,[data-anchor-id="living-basic-player"],.LivePlayer_LivingPlayer');
        const r = el.getBoundingClientRect();
        const a = (r.width || 0) * (r.height || 0);
        if (inPlayer && a > bestArea) { bestArea = a; bestIn = el; }
        if (!blobV && /^blob:/.test(src)) {
          // 排除侧栏广告/推荐/评论等小区域里的 blob 视频
          const smallArea = typeof el.closest === 'function' ? el.closest(
            '[class*="sidebar"],[class*="Sidebar"],[class*="recommend"],[class*="Recommend"],' +
            '[class*="comment"],[class*="Comment"],[class*="related"],[class*="Related"],' +
            '[data-e2e*="related"]') : null;
          if (!smallArea && (inPlayer || a === 0 || a >= 320 * 180)) blobV = el;
        }
      }
      v = bestIn || blobV;
    } catch (e) {}

    if (v) {
      let c = v.parentElement, d = 0;
      while (c && c !== document.body && d++ < 8) {
        const r = c.getBoundingClientRect();
        if ((r.width || 0) > 320 && (r.height || 0) > 180) {
          return { video: v, container: c };
        }
        c = c.parentElement;
      }
    }

    try {
      const ld = document.querySelector('.douyin-player-loading,[class*="douyin-player-loading"]');
      if (ld) {
        let p = ld.parentElement, d = 0;
        while (p && p !== document.body && d++ < 10) {
          const r = p.getBoundingClientRect();
          if ((r.width || 0) > 320 && (r.height || 0) > 180) {
            return { video: null, container: p };
          }
          p = p.parentElement;
        }
      }
    } catch (e) {}

    // 最后的兜底：连加载遮罩都没有时，用播放器布局框本身
    try {
      const boxes = document.querySelectorAll(
        '#PlayerLayout,[id^="living_player_container"],[data-anchor-id="living-basic-player"]');
      for (let i = 0; i < boxes.length; i++) {
        const r = boxes[i].getBoundingClientRect();
        if ((r.width || 0) > 320 && (r.height || 0) > 180) {
          return { video: null, container: boxes[i] };
        }
      }
    } catch (e) {}
    return null;
  }

  // 原生出过画面后持续监测：画面丢失或冻结满 15 秒仍允许启用备用播放器
  function monitorNative() {
    try {
      if (!isLivePage()) return;
      let v = state.videoEl;
      if (!v || !v.isConnected) {
        const f = findPlayer();
        v = f && f.video;
        if (v) {
          state.videoEl = v;
          state.nativeLastTime = v.currentTime || 0;
          state.nativeProgressAt = Date.now();
          state.healthyBadAt = 0;
        }
      }
      const now = Date.now();
      const hasPic = !!(v && nativeHasPicture(v));
      let stalled = false;
      if (v) {
        if (v.paused || v.ended) {
          state.nativeLastTime = v.currentTime || 0;
          state.nativeProgressAt = now;
        } else if (hasPic) {
          const t = v.currentTime || 0;
          if (t > state.nativeLastTime + 0.05) {
            state.nativeLastTime = t;
            state.nativeProgressAt = now;
          } else if (!state.nativeProgressAt) {
            state.nativeProgressAt = now;
          } else if (now - state.nativeProgressAt >= 15000) {
            stalled = true;
          }
        }
      }
      const bad = !hasPic || stalled;
      if (!bad) { state.healthyBadAt = 0; return; }
      if (!state.healthyBadAt) state.healthyBadAt = now;
      if (now - state.healthyBadAt >= 15000) {
        state.healthy = false;
        state.healthyBadAt = 0;
        state.videoAt = now - 15000;
        state.sawAt = now - 15000;
        log(stalled ? '原生播放器画面冻结 15 秒，重新启用备用播放器' :
          '原生播放器失去画面 15 秒，重新启用备用播放器');
      }
    } catch (e) {}
  }

  function tick() {
    try {
      if (location.href !== state.href) { reset(); return; }

      if (state.activated) {
        if (state.stage && !state.stage.isConnected) rebuild();
        return;
      }
      if (!isLivePage()) return;
      if (state.healthy) {
        monitorNative();
        if (state.healthy) return;
      }

      const found = findPlayer();
      if (!found) {
        if (!state.room) retryRoomFetch();
        return;
      }

      // 情况 A：页面里已经有原生 <video>（即使被站点 display:none，用 canvas 渲染也算）
      if (found.video) {
        const v = found.video;
        if (state.videoEl !== v) state.videoEl = v;
        // 从第一次看到 <video> 就开始计时，站点反复换元素也不重置
        if (!state.videoAt) {
          state.videoAt = Date.now();
          log('发现原生播放器 <video>，开始 15 秒观察');
        }

        // 原生已经出画面 → 让给原生，本页面不再启用备用播放器
        if (nativeHasPicture(v)) {
          state.healthy = true;
          state.healthyBadAt = 0;
          state.nativeLastTime = v.currentTime || 0;
          state.nativeProgressAt = Date.now();
          log('原生播放器已出画面（' + v.videoWidth + 'x' + v.videoHeight + '），备用播放器不启用');
          return;
        }

        if (Date.now() - state.videoAt < 15000) return; // 15 秒观察期

        if (!state.room) { retryRoomFetch(); return; }
        log('原生播放器 15 秒仍未出画面（videoWidth=' + v.videoWidth +
          '，readyState=' + v.readyState +
          (v.error ? '，错误=' + v.error.code : '') + '）');
        activate(found);
        return;
      }

      // 情况 B：连 <video> 都没有（页面框架没起来，只剩黑框 / 加载遮罩）
      if (!state.sawAt) state.sawAt = Date.now();
      if (!state.room) { retryRoomFetch(); return; }
      if (Date.now() - state.sawAt >= 15000) {
        log('15 秒内没有出现原生 <video>，启用备用播放器');
        activate(found);
      }
    } catch (e) {}
  }

  // 页面框架坏了时，主动回读一次页面 HTML，尽量把流地址捞出来
  function retryRoomFetch() {
    if (state.room || state.htmlTried || !isLivePage()) return;
    state.htmlTried = true;
    try {
      const hrefAt = location.href;
      window.fetch(location.href, { credentials: 'include', cache: 'no-store' })
        .then(function (r) { return r.text(); })
        .then(function (t) {
          if (location.href !== hrefAt || !isLivePage()) return;
          takeFromText(t, '页面回读');
        })
        .catch(function () {});
    } catch (e) {}
  }

  /* ================= 界面 ================= */

  // 受控定时器：reset 后 generation 变化则自动忽略，teardown 时统一清理
  function later(fn, ms) {
    const gen = state.gen;
    const id = setTimeout(function () {
      if (gen !== state.gen) return;
      try { fn(); } catch (e) {}
    }, ms);
    state.timers.push(id);
    return id;
  }

  function saveStyle(el, prop) {
    if (!el) return null;
    const list = state.styleSaves;
    for (let i = 0; i < list.length; i++) {
      if (list[i].el === el && list[i].prop === prop) return list[i];
    }
    const rec = {
      el: el,
      prop: prop,
      value: el.style.getPropertyValue(prop),
      priority: el.style.getPropertyPriority(prop)
    };
    list.push(rec);
    return rec;
  }

  function restoreStyle(rec) {
    if (!rec) return;
    try {
      if (rec.value) rec.el.style.setProperty(rec.prop, rec.value, rec.priority);
      else rec.el.style.removeProperty(rec.prop);
    } catch (e) {}
  }

  function restoreAllStyles() {
    const list = state.styleSaves || [];
    for (let i = list.length - 1; i >= 0; i--) restoreStyle(list[i]);
    state.styleSaves = [];
    (state.hidden || []).forEach(function (el) {
      try { el.__dyHlsHidden = false; } catch (e) {}
    });
    state.hidden = [];
  }

  // 释放我们创建的 video：暂停并清掉 src/srcObject，避免后台继续拉流/占音频
  function releaseVideo(v) {
    if (!v) return;
    try { if (!v.paused) v.pause(); } catch (e) {}
    try { v.srcObject = null; } catch (e) {}
    try { v.removeAttribute('src'); } catch (e) {}
    try { if (typeof v.load === 'function') v.load(); } catch (e) {}
  }

  function getFullscreenElement() {
    try {
      return document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement || null;
    } catch (e) { return null; }
  }

  function exitFullscreenCompat() {
    try {
      const fn = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen;
      if (fn) {
        const p = fn.call(document);
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
  }

  function requestFullscreenCompat(el) {
    try {
      if (!el) return;
      const fn = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen;
      if (fn) {
        const p = fn.call(el);
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
  }

  function getHlsLib() {
    try {
      const H = window.Hls;
      if (!H || typeof H.isSupported !== 'function') return null;
      return H;
    } catch (e) { return null; }
  }

  function createVideoEl() {
    const v = document.createElement('video');
    v.__dyHlsOwn = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.controls = false;
    // display/visibility/opacity 全部用 !important：
    // 抖音的样式表可能会隐藏播放器里的 video（它自己用 canvas 渲染），
    // 不强制显示就会出现“有声音、黑屏”。
    v.style.cssText = 'position:absolute!important;left:0!important;top:0!important;' +
      'width:100%!important;height:100%!important;object-fit:contain!important;' +
      'background:#000!important;display:block!important;visibility:visible!important;opacity:1!important;';
    // 暂停/播放状态变化时同步底部操作栏按钮图标
    v.addEventListener('play', updatePauseBtn);
    v.addEventListener('playing', updatePauseBtn);
    v.addEventListener('pause', updatePauseBtn);
    v.addEventListener('volumechange', function () {
      if (state.video === v) syncVolumeUI();
    });
    return v;
  }

  // 分离 muted 与音量记忆，滑块/图标始终与实际状态一致
  function syncVolumeUI() {
    const ui = state.ui, video = state.video;
    if (!ui || !video) return;
    const silent = video.muted || video.volume === 0;
    if (ui.muteBtn) ui.muteBtn.textContent = silent ? '🔇' : '🔊';
    if (ui.vol) ui.vol.value = String(video.muted ? 0 : video.volume);
  }

  // 底部暂停按钮：播放中显示暂停图标，暂停时显示播放图标
  function updatePauseBtn() {
    const ui = state.ui;
    if (!ui || !ui.pauseBtn) return;
    const v = state.video;
    const paused = !v || v.paused;
    ui.pauseBtn.textContent = paused ? '▶' : '⏸';
    ui.pauseBtn.title = paused ? '播放' : '暂停';
  }

  // 左上角提示避让抖音的直播间顶栏（#room_info_bar），放在它下方
  function positionHint(stageRect) {
    const hint = state.ui && state.ui.hint;
    if (!hint || !stageRect) return;
    let top = 10;
    try {
      const bar = document.getElementById('room_info_bar');
      if (bar) {
        const br = bar.getBoundingClientRect();
        // 顶栏可见且压在播放器顶部时，提示挪到顶栏底边下方 8px
        if (br.width > 0 && br.height > 0 &&
            br.bottom > stageRect.top && br.top < stageRect.top + 120) {
          const off = Math.ceil(br.bottom - stageRect.top) + 8;
          if (off > 0 && off < stageRect.height * 0.5) top = Math.max(10, off);
        }
      }
    } catch (e) {}
    hint.style.top = top + 'px';
  }

  // 让浮层（提示 + 操作栏）跟随 stage 的位置
  function placeOverlay() {
    const o = state.overlay, s = state.stage;
    if (!o || !s) return;
    let r;
    try { r = s.getBoundingClientRect(); } catch (e) { return; }
    positionHint(r);
    if (o.parentElement === s) {
      // 全屏元素就是 stage：直接铺满它
      o.style.position = 'absolute';
      o.style.left = '0';
      o.style.top = '0';
      o.style.width = '100%';
      o.style.height = '100%';
      return;
    }
    const host = o.parentElement;
    if (host && host !== document.body && host !== document.documentElement) {
      // 全屏元素是抖音的祖先容器：坐标换算成相对该容器的位置
      let fr;
      try { fr = host.getBoundingClientRect(); } catch (e) { fr = { left: 0, top: 0 }; }
      o.style.position = 'absolute';
      o.style.left = (r.left - fr.left) + 'px';
      o.style.top = (r.top - fr.top) + 'px';
    } else {
      o.style.position = 'fixed';
      o.style.left = r.left + 'px';
      o.style.top = r.top + 'px';
    }
    o.style.width = Math.max(0, r.width) + 'px';
    o.style.height = Math.max(0, r.height) + 'px';
  }

  // 全屏切换时，把浮层搬进全屏元素内部（否则全屏时看不到）
  function syncOverlayHost() {
    const o = state.overlay, s = state.stage;
    if (!o || !s) return;
    let host = document.body || document.documentElement;
    const fs = getFullscreenElement();
    if (fs && fs !== document.body && fs !== document.documentElement &&
        (fs === s || fs.contains(s))) {
      host = fs;
    }
    if (o.parentElement !== host) {
      try { host.appendChild(o); } catch (e) {}
    }
    placeOverlay();
  }

  function buildUI() {
    const parent = state.container || (state.orig && state.orig.parentElement);
    if (!parent) return;
    const orig = state.orig;

    let pos = '';
    try { pos = getComputedStyle(parent).position; } catch (e) {}
    if (!pos || pos === 'static') {
      saveStyle(parent, 'position');
      parent.style.position = 'relative';
    }

    const stage = document.createElement('div');
    stage.style.cssText = 'position:absolute!important;left:0!important;top:0!important;' +
      'width:100%!important;height:100%!important;z-index:1!important;' +
      'background:#000!important;overflow:hidden!important;display:block!important;' +
      'visibility:visible!important;';

    const v = createVideoEl();
    stage.appendChild(v);

    // 左上角小字提示
    const hint = document.createElement('div');
    hint.textContent = '备用播放器 · 测速中…';
    hint.style.cssText = 'position:absolute;left:10px;top:10px;z-index:5;' +
      'font:12px/1.5 sans-serif;color:#fff;background:rgba(0,0,0,.55);' +
      'padding:2px 8px;border-radius:4px;pointer-events:none;opacity:.85;';

    // 底部操作栏
    const bar = document.createElement('div');
    bar.style.cssText = 'position:absolute;left:0;right:0;bottom:0;height:46px;z-index:6;' +
      'display:flex;align-items:center;gap:10px;padding:0 12px;' +
      'background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.72));' +
      'opacity:0;pointer-events:none;transition:opacity .18s;';

    const label = document.createElement('span');
    label.textContent = '清晰度';
    label.style.cssText = 'font:12px/1 sans-serif;color:#eee;';

    const sel = document.createElement('select');
    sel.style.cssText = 'font:12px sans-serif;background:#222;color:#fff;border:1px solid #555;' +
      'border-radius:4px;padding:3px 4px;outline:none;cursor:pointer;';
    (state.room.streams || []).forEach(function (s) {
      const o = document.createElement('option');
      o.value = s.key;
      o.textContent = s.label;
      sel.appendChild(o);
    });

    const muteBtn = document.createElement('button');
    muteBtn.textContent = '🔊';
    muteBtn.style.cssText = 'background:transparent;border:0;color:#fff;font-size:16px;' +
      'cursor:pointer;padding:0 2px;line-height:1;';

    const vol = document.createElement('input');
    vol.type = 'range';
    vol.min = '0';
    vol.max = '1';
    vol.step = '0.01';
    vol.value = '1';
    vol.style.cssText = 'width:80px;accent-color:#fe2c55;cursor:pointer;';

    const spacer = document.createElement('span');
    spacer.style.cssText = 'flex:1;';

    const pauseBtn = document.createElement('button');
    pauseBtn.textContent = '▶';
    pauseBtn.title = '播放';
    pauseBtn.style.cssText = 'background:transparent;border:0;color:#fff;font-size:18px;' +
      'cursor:pointer;padding:0 4px;line-height:1;';

    const fsBtn = document.createElement('button');
    fsBtn.textContent = '⛶';
    fsBtn.title = '全屏';
    fsBtn.style.cssText = 'background:transparent;border:0;color:#fff;font-size:18px;' +
      'cursor:pointer;padding:0 4px;line-height:1;';

    bar.appendChild(label);
    bar.appendChild(sel);
    bar.appendChild(muteBtn);
    bar.appendChild(vol);
    bar.appendChild(spacer);
    bar.appendChild(pauseBtn);
    bar.appendChild(fsBtn);

    // 提示和操作栏放到 body 下的独立浮层里，避免被抖音的礼物栏（#BottomLayout，z-index:10）
    // 盖住；浮层用 fixed 定位跟随 stage 的位置，全屏时再搬回全屏元素内部。
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;' +
      'z-index:2147483000;pointer-events:none;overflow:hidden;';
    overlay.appendChild(hint);
    overlay.appendChild(bar);

    if (orig && orig.parentElement === parent) parent.insertBefore(stage, orig.nextSibling);
    else parent.appendChild(stage);

    state.stage = stage;
    state.overlay = overlay;
    state.listeners = [];
    state.video = v;
    state.ui = { hint: hint, bar: bar, sel: sel, muteBtn: muteBtn, vol: vol, pauseBtn: pauseBtn, fsBtn: fsBtn };
    updatePauseBtn();
    syncVolumeUI();

    (document.body || document.documentElement).appendChild(overlay);
    syncOverlayHost();

    function listen(target, type, fn, opts) {
      try { target.addEventListener(type, fn, opts); state.listeners.push([target, type, fn, opts]); } catch (e) {}
    }

    /* ---- 交互 ---- */
    function showBar() {
      if (!state.ui) return;
      placeOverlay();
      state.ui.bar.style.opacity = '1';
      state.ui.bar.style.pointerEvents = 'auto';
      clearTimeout(state.hideTimer);
      state.hideTimer = setTimeout(function () {
        if (!state.ui) return;
        state.ui.bar.style.opacity = '0';
        state.ui.bar.style.pointerEvents = 'none';
      }, 2600);
    }

    // 鼠标在播放器区域内移动就显示操作栏（即使鼠标下面是抖音自己的浮层）
    function onMove(ev) {
      if (!state.stage) return;
      const r = state.stage.getBoundingClientRect();
      if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) showBar();
    }
    listen(document, 'mousemove', onMove, true);
    listen(window, 'resize', placeOverlay);
    listen(document, 'scroll', placeOverlay, true);
    listen(document, 'click', function (ev) {
      // 抖音「长时间无操作」弹窗的「继续播放」按钮：点击后恢复备用播放器并隐藏弹窗
      if (!state.activated || !state.idlePaused) return;
      try {
        const pop = findIdlePopup();
        if (!pop) return;
        let n = ev.target;
        if (n && n.nodeType !== 1) n = n.parentElement;
        let btn = null;
        for (let d = 0; n && d < 6; d++, n = n.parentElement) {
          if (!pop.contains(n)) break;
          if ((n.textContent || '').trim() === '继续播放' && n.childElementCount <= 1) {
            btn = n; break;
          }
        }
        if (!btn) return;
        later(function () { resumeFromIdle(); }, 0);
        later(function () { hideIdlePopup(); }, 100);
      } catch (e) {}
    }, true);

    sel.addEventListener('change', function () {
      const k = sel.value;
      if (k) startPlayback(k);
      showBar();
    });

    muteBtn.addEventListener('click', function () {
      const video = state.video;
      if (!video) return;
      if (video.muted || video.volume === 0) {
        video.muted = false;
        if (video.volume === 0) {
          const restore = state.lastVolume > 0 ? state.lastVolume : 1;
          video.volume = restore;
        }
      } else {
        state.lastVolume = video.volume;
        video.muted = true;
      }
      syncVolumeUI();
      showBar();
    });

    vol.addEventListener('input', function () {
      const video = state.video;
      if (!video) return;
      const val = Math.max(0, Math.min(1, parseFloat(vol.value) || 0));
      if (val > 0) {
        state.lastVolume = val;
        video.volume = val;
        video.muted = false;
      } else {
        video.volume = 0;
        video.muted = true;
      }
      syncVolumeUI();
      showBar();
    });

    pauseBtn.addEventListener('click', function () {
      const video = state.video;
      if (!video) return;
      if (video.paused) {
        try { video.play().catch(showPlayBtn); } catch (e) {}
      } else {
        try { video.pause(); } catch (e) {}
      }
      updatePauseBtn();
      showBar();
    });

    fsBtn.addEventListener('click', function () {
      try {
        if (getFullscreenElement()) {
          exitFullscreenCompat();
        } else {
          // 抖音播放器的全屏目标是 document.body，并且有自己的全屏状态机；
          // 直接对 stage 调 requestFullscreen 会被站点的全屏状态判成“非全屏”
          // 而立刻退出（闪一下就缩回来）。这里优先触发抖音原生全屏按钮，
          // 让站点自己完成全屏切换；原生按钮不可用时再退回 stage 全屏。
          let clicked = false;
          try {
            const roots = [];
            if (state.container) roots.push(state.container);
            roots.push(document);
            const selectors = [
              '.douyin-player-fullscreen .douyin-player-icon',
              '[class*="fullscreen" i] [class*="icon" i]',
              '[class*="Fullscreen"] button',
              'button[aria-label*="全屏"]',
              '[title*="全屏"]'
            ];
            let target = null;
            for (let ri = 0; ri < roots.length && !target; ri++) {
              for (let i = 0; i < selectors.length && !target; i++) {
                let els;
                try { els = roots[ri].querySelectorAll(selectors[i]); } catch (e) { continue; }
                for (let j = 0; j < els.length; j++) {
                  const el = els[j];
                  if (el.__dyHlsOwn || (state.overlay && state.overlay.contains(el))) continue;
                  target = el.firstElementChild || el;
                  break;
                }
              }
            }
            if (target) {
              target.dispatchEvent(new MouseEvent('click', {
                bubbles: true, cancelable: true, view: window
              }));
              clicked = true;
            }
          } catch (e) {}
          const tryFallback = function () {
            if (getFullscreenElement()) return;
            requestFullscreenCompat(state.stage);
          };
          if (clicked) later(tryFallback, 350);
          else tryFallback();
        }
      } catch (e) {}
      showBar();
    });

    function onFullscreenChange() {
      syncOverlayHost();
      if (state.ui) state.ui.fsBtn.textContent = getFullscreenElement() ? '⤢' : '⛶';
    }
    listen(document, 'fullscreenchange', onFullscreenChange);
    listen(document, 'webkitfullscreenchange', onFullscreenChange);
    listen(document, 'mozfullscreenchange', onFullscreenChange);

    // 页面结构变化时清理遮罩；只观察子节点，避免 style/class 改写触发自身
    try {
      state.observer = new MutationObserver(function () {
        clearTimeout(state.tidyTimer);
        state.tidyDirty = true;
        state.tidyTimer = setTimeout(tidy, 300);
      });
      state.observer.observe(parent, { childList: true, subtree: true });
    } catch (e) {}
  }

  /* ================= 长时间无操作弹窗 ================= */

  function findIdlePopup() {
    // 先用已知类名找，找不到再按文字兜底（类名是有哈希的，可能会变）
    try {
      const btns = document.querySelectorAll('.JL05k7eS');
      for (let i = 0; i < btns.length; i++) {
        const el = btns[i];
        if ((el.textContent || '').trim() !== '继续播放' || !el.getClientRects().length) continue;
        let p = el.parentElement, d = 0;
        while (p && p !== document.body && d++ < 6) {
          if ((p.textContent || '').indexOf('长时间无操作') !== -1) return p;
          p = p.parentElement;
        }
      }
    } catch (e) {}

    try {
      const r = document.evaluate("//*[contains(text(),'长时间无操作')]", document, null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let i = 0; i < r.snapshotLength; i++) {
        const el = r.snapshotItem(i);
        if (!el.getClientRects().length) continue;
        let p = el, d = 0;
        while (p && p !== document.body && d++ < 8) {
          if ((p.textContent || '').indexOf('继续播放') !== -1) return p;
          p = p.parentElement;
        }
        // 找不到「继续播放」按钮时不要返回，避免误隐藏其他文案
      }
    } catch (e) {}
    return null;
  }

  function restoreIdlePopup() {
    const rec = state.idlePopup;
    state.idlePopup = null;
    if (!rec) return;
    try {
      if (rec.value) rec.el.style.setProperty('display', rec.value, rec.priority);
      else rec.el.style.removeProperty('display');
    } catch (e) {}
  }

  function hideIdlePopup() {
    try {
      const pop = findIdlePopup();
      if (!pop) return;
      if (state.idlePopup && state.idlePopup.el !== pop) restoreIdlePopup();
      if (!state.idlePopup) {
        state.idlePopup = {
          el: pop,
          value: pop.style.getPropertyValue('display'),
          priority: pop.style.getPropertyPriority('display')
        };
      }
      pop.style.setProperty('display', 'none', 'important');
    } catch (e) {}
  }

  function resumeFromIdle() {
    hideIdlePopup();
    state.idlePaused = false;
    // 站点自己的点击处理会尝试恢复原生播放，这里再把原生压回去
    neutralize();
    const v = state.video;
    if (state.activated && v && v.paused) {
      try { v.play().catch(showPlayBtn); } catch (e) {}
    }
    updatePauseBtn();
    log('点击“继续播放”，恢复备用播放器');
  }

  function checkIdlePopup() {
    if (!state.activated || !state.stage) return;
    const pop = findIdlePopup();
    if (!pop) {
      if (state.idlePaused) {
        const rec = state.idlePopup;
        const hiddenByUs = rec && rec.el && rec.el.isConnected &&
          rec.el.style.getPropertyValue('display') === 'none' &&
          rec.el.style.getPropertyPriority('display') === 'important' &&
          (rec.el.textContent || '').indexOf('继续播放') !== -1;
        if (!hiddenByUs) {
          state.idlePaused = false;
          if (!rec || !rec.el || !rec.el.isConnected) restoreIdlePopup();
          updatePauseBtn();
          log('“长时间无操作”弹窗已消失，复位暂停状态');
        }
      }
      return;
    }
    if (!state.idlePaused) {
      state.idlePaused = true;
      const v = state.video;
      if (v && !v.paused) {
        try { v.pause(); } catch (e) {}
        log('检测到“长时间无操作，已暂停播放”弹窗，暂停备用播放器');
      }
    }
  }

  /* ================= 隐藏抖音的遮罩 / 旧控制栏 ================= */

  function markHide(el, prop) {
    if (!el || el.__dyHlsHidden) return;
    el.__dyHlsHidden = true;
    saveStyle(el, prop);
    el.style.setProperty(prop, prop === 'display' ? 'none' : 'hidden', 'important');
    state.hidden.push(el);
  }

  function tidy() {
    if (!state.activated || !state.stage || !state.stage.parentElement) return;
    const now = Date.now();
    if (!state.tidyDirty && now - state.lastTidy < 2000) return;
    state.tidyDirty = false;
    state.lastTidy = now;
    injectCss();
    const container = state.stage.parentElement;
    const cr = container.getBoundingClientRect();
    if (!cr.width || !cr.height) return;
    const area = cr.width * cr.height;

    let nodes;
    try { nodes = container.querySelectorAll('*'); } catch (e) { return; }
    const limit = Math.min(nodes.length, 800);

    for (let i = 0; i < limit; i++) {
      const el = nodes[i];
      if (el === state.stage || state.stage.contains(el) || el.__dyHlsOwn || el.__dyHlsHidden) continue;
      // 全屏时浮层可能被搬进 container，绝不能隐藏自己的操作栏
      if (state.overlay && (el === state.overlay || state.overlay.contains(el))) continue;

      const cls = (typeof el.className === 'string') ? el.className :
        (el.getAttribute && el.getAttribute('class')) || '';
      const txt = el.childElementCount === 0 ? (el.textContent || '').trim() : '';

      // 1) 抖音的「直播加载中」遮罩：按明确类名直接隐藏
      if (/douyin-player-loading/i.test(cls)) {
        markHide(el, 'display');
        continue;
      }

      // 通用加载类名/文案只在它本身就是覆盖大部分画面的遮罩时才隐藏
      const explicitLoader = /(^|[\s_-])(loading|loader|spinner|spin)([\s_-]|$)/i.test(cls);
      const maskText = /^(直播)?加载中[.。…]*$/.test(txt);
      if (explicitLoader || maskText) {
        const r = el.getBoundingClientRect();
        const ea = (r.width || 0) * (r.height || 0);
        if (ea > area * 0.25) {
          markHide(el, 'display');
          continue;
        }
      }

      // 2) 原生底部控制栏（先按类名/控件特征筛选，再触发布局计算）
      const looksBar = /control|toolbar|bottom|footer|action/i.test(cls) ||
        !!el.querySelector('button, svg, input, [role="button"]');
      if (!looksBar) continue;
      const r = el.getBoundingClientRect();
      const nearBottom = r.bottom > cr.bottom - 150 && r.top > cr.top + cr.height * 0.55;
      const wide = (r.width || 0) > cr.width * 0.55;
      const short = (r.height || 0) > 20 && (r.height || 0) < 170;
      if (nearBottom && wide && short) {
        markHide(el, 'visibility');
      }
    }
  }

  /* ================= 选清晰度 ================= */

  function fetchPlaylistText(url, signal) {
    return fetch(url, { cache: 'no-store', signal: signal }).then(function (r) {
      if (!r.ok) throw new Error('m3u8 ' + r.status);
      return r.text();
    });
  }

  // 解析 m3u8：如果是 master playlist，选择最低带宽子清单继续解析
  function resolveMediaPlaylist(url, signal, depth) {
    return fetchPlaylistText(url, signal).then(function (text) {
      if (depth < 2 && /#EXT-X-STREAM-INF/i.test(text)) {
        const lines = text.split('\n').map(function (s) { return s.trim(); });
        let best = '', bestBw = Infinity;
        for (let i = 0; i < lines.length; i++) {
          if (!/^#EXT-X-STREAM-INF/i.test(lines[i])) continue;
          let j = i + 1;
          while (j < lines.length && (!lines[j] || lines[j].charAt(0) === '#')) j++;
          if (j >= lines.length) continue;
          const m = /BANDWIDTH=(\d+)/i.exec(lines[i]);
          const bw = m ? parseInt(m[1], 10) : 0;
          if (!best || bw < bestBw) { best = lines[j]; bestBw = bw; }
          i = j;
        }
        if (!best) throw new Error('no variant');
        return resolveMediaPlaylist(new URL(best, url).href, signal, depth + 1);
      }
      return { text: text, url: url };
    });
  }

  function firstSegment(m3u8Url, signal) {
    return resolveMediaPlaylist(m3u8Url, signal, 0).then(function (res) {
      const lines = res.text.split('\n').map(function (s) { return s.trim(); })
        .filter(function (s) { return s && s.charAt(0) !== '#'; });
      const line = lines[lines.length - 1];
      if (!line) throw new Error('no segment');
      return new URL(line, res.url).href;
    });
  }

  // 用流式读取测 512KB，避免下载整个分片
  function measureMbps(gen, seq) {
    const streams = (state.room && state.room.streams) || [];
    const s = streams[streams.length - 1]; // 最低档
    if (!s) return Promise.resolve(null);
    const ctrl = new AbortController();
    state.measureAbort = ctrl;
    const signal = ctrl.signal;
    function stale() {
      return gen !== state.gen || seq !== state.measureSeq || signal.aborted;
    }

    return firstSegment(s.url, signal).then(function (seg) {
      if (stale()) throw new Error('aborted');
      const t0 = performance.now();
      return fetch(seg, { cache: 'no-store', signal: signal }).then(function (r) {
        if (!r.ok) throw new Error('segment ' + r.status);
        if (!r.body || !r.body.getReader) {
          const cl = parseInt(r.headers.get('content-length') || '0', 10);
          if (cl > 2 * 1024 * 1024) throw new Error('segment too large');
          return r.arrayBuffer().then(function (b) {
            if (stale()) throw new Error('aborted');
            const sec = Math.max(0.05, (performance.now() - t0) / 1000);
            return (b.byteLength * 8 / 1e6) / sec;
          });
        }
        const reader = r.body.getReader();
        let bytes = 0;
        return (function pump() {
          return reader.read().then(function (res) {
            if (stale()) {
              try { reader.cancel(); } catch (e) {}
              throw new Error('aborted');
            }
            if (res.done) return bytes;
            bytes += res.value.length;
            if (bytes >= MAX_MEASURE_BYTES) {
              try { reader.cancel(); } catch (e) {}
              return bytes;
            }
            return pump();
          });
        })().then(function (n) {
          const sec = Math.max(0.05, (performance.now() - t0) / 1000);
          return (n * 8 / 1e6) / sec;
        });
      });
    }).catch(function (e) {
      if (e && e.name === 'AbortError') return null;
      if (stale()) return null;
      log('测速失败：' + e);
      return null;
    }).then(function (v) {
      if (state.measureAbort === ctrl) state.measureAbort = null;
      return v;
    });
  }

  function pickQuality(mbps) {
    const streams = (state.room && state.room.streams) || [];
    if (!streams.length) return '';
    if (!mbps || !isFinite(mbps)) return streams[Math.min(1, streams.length - 1)].key;
    const target = mbps * 0.65;
    // streams 已按清晰度从高到低排好，选能流畅播放的最高档
    for (let i = 0; i < streams.length; i++) {
      if ((streams[i].mbps || 0) <= target) return streams[i].key;
    }
    return streams[streams.length - 1].key;
  }

  function streamByKey(key) {
    return (state.room && state.room.byKey && state.room.byKey[key]) || null;
  }

  function autoStart() {
    if (!state.room || !state.ui) return;
    const gen = state.gen, href = state.href, room = state.room;
    const seq = ++state.measureSeq;
    measureMbps(gen, seq).then(function (mbps) {
      if (gen !== state.gen || state.href !== href || state.room !== room) return;
      if (seq !== state.measureSeq) return;
      if (!state.activated || !state.ui) return;
      const k = pickQuality(mbps);
      const s = streamByKey(k);
      log('测速 ' + (mbps ? mbps.toFixed(1) + ' Mbps' : '失败') + '，选择 ' + (s ? s.label : k));
      startPlayback(k);
    });
  }

  function abortMeasure() {
    state.measureSeq++;
    const ctrl = state.measureAbort;
    state.measureAbort = null;
    if (ctrl) { try { ctrl.abort(); } catch (e) {} }
  }

  /* ================= 播放 ================= */

  function showPlayBtn() {
    if (!state.stage || state.playBtn) return;
    const b = document.createElement('button');
    b.textContent = '点击播放';
    b.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);' +
      'z-index:7;font:16px sans-serif;padding:10px 22px;border-radius:8px;border:0;' +
      'background:#fe2c55;color:#fff;cursor:pointer;';
    b.onclick = function () {
      b.remove();
      state.playBtn = null;
      if (state.video) state.video.play().catch(function () {});
    };
    state.stage.appendChild(b);
    state.playBtn = b;
  }

  // 当前清晰度放不出来时，自动降一档再试
  function tryFallback(reason) {
    if (!state.room || state.decodeFails > 3) return false;
    const streams = state.room.streams || [];
    let i = -1;
    for (let j = 0; j < streams.length; j++) {
      if (streams[j].key === state.lastKey) { i = j; break; }
    }
    if (i < 0 || i >= streams.length - 1) return false;
    const next = streams[i + 1];
    log(reason + '，降到 ' + next.label + ' 重试');
    startPlayback(next.key);
    return true;
  }

  function startPlayback(key) {
    const stream = streamByKey(key);
    const url = stream && stream.url;
    if (!url || !state.stage) return;
    const label = stream.label || key;
    const gen = state.gen;
    abortMeasure();
    state.lastKey = key;
    if (state.ui && state.ui.sel) state.ui.sel.value = key;
    // 左上角只显示「备用播放器 · 清晰度」，每次切换都同步更新
    if (state.ui && state.ui.hint) state.ui.hint.textContent = '备用播放器 · ' + label;

    if (state.hls) { try { state.hls.destroy(); } catch (e) {} state.hls = null; }
    if (state.playBtn) { try { state.playBtn.remove(); } catch (e) {} state.playBtn = null; }

    // 每次都换一个新的 video 元素，避免在同一元素上重建 MSE 导致第二次切换失效
    const old = state.video;
    const v = createVideoEl();
    if (old) {
      try {
        v.muted = old.muted;
        v.volume = old.volume;
      } catch (e) {}
    }
    if (old && old.parentNode) {
      old.parentNode.replaceChild(v, old);
      releaseVideo(old);
    } else {
      state.stage.insertBefore(v, state.stage.firstChild);
      if (old) releaseVideo(old);
    }
    state.video = v;
    updatePauseBtn();
    syncVolumeUI();

    let stableTimer = 0;
    v.addEventListener('playing', function () {
      if (state.video !== v) return;
      if (state.playBtn) { try { state.playBtn.remove(); } catch (e) {} state.playBtn = null; }
      const cur = streamByKey(state.lastKey);
      log('备用播放器开始播放（' + (cur ? cur.label : state.lastKey) + '）');
      clearTimeout(stableTimer);
      stableTimer = later(function () {
        if (state.video !== v || !state.activated) return;
        if (!v.error && !v.paused && v.videoWidth > 0 && v.currentTime > 0.5) {
          state.decodeFails = 0;
        }
      }, 5000);
    });

    const HlsLib = getHlsLib();
    const nativeHls = !!(v.canPlayType && (
      v.canPlayType('application/vnd.apple.mpegurl') ||
      v.canPlayType('application/x-mpegURL')));
    if (!HlsLib) {
      log('播放库 hls.js ' + HLS_VERSION + ' 未加载或不可用，可能是 CDN 被拦截');
    }
    if (!HlsLib && !nativeHls) {
      if (state.ui) state.ui.hint.textContent = '播放库加载失败，请检查网络';
    }

    let h = null;
    if (HlsLib && HlsLib.isSupported()) {
      try {
        if (HlsLib.version && HlsLib.version !== HLS_VERSION) {
          log('hls.js 版本为 ' + HlsLib.version + '，期望 ' + HLS_VERSION);
        }
        h = new HlsLib({ enableWorker: true, lowLatencyMode: false });
      } catch (e) {
        log('hls.js 初始化失败：' + e);
        h = null;
      }
    }

    if (h) {
      let netErrors = 0, mediaErrors = 0;
      h.on(HlsLib.Events.MANIFEST_PARSED, function () {
        if (state.video !== v || gen !== state.gen) return;
        log('HLS 清单已加载');
        v.play().catch(showPlayBtn);
      });
      h.on(HlsLib.Events.ERROR, function (_, data) {
        if (!data || !data.fatal || gen !== state.gen || state.video !== v) return;
        log('HLS 致命错误：' + data.type + ' / ' + data.details);
        try {
          if (data.type === HlsLib.ErrorTypes.NETWORK_ERROR && netErrors++ < 2) {
            h.startLoad();
            return;
          }
          if (data.type === HlsLib.ErrorTypes.MEDIA_ERROR && mediaErrors++ < 1) {
            h.recoverMediaError();
            return;
          }
        } catch (e) {}
        state.decodeFails++;
        if (!tryFallback('播放失败（' + data.details + '）')) {
          if (state.ui) state.ui.hint.textContent = '备用播放器失败：' + data.details;
        }
      });
      h.loadSource(url);
      h.attachMedia(v);
      state.hls = h;
    } else {
      v.src = url;
      v.addEventListener('loadedmetadata', function () {
        if (state.video === v && gen === state.gen) v.play().catch(showPlayBtn);
      });
    }

    // 清单还没就绪时 play() 会被拒，MANIFEST_PARSED 里会再试；这里不弹按钮免得闪烁
    v.play().catch(function () {});

    // 6 秒后体检：有声音没画面（多半是该清晰度编码不支持）就自动降档
    later(function () {
      if (state.video !== v || !state.activated) return;
      let info = '';
      try {
        info = (v.paused ? '暂停' : '播放中') +
          ' t=' + (v.currentTime || 0).toFixed(1) +
          ' 画面=' + v.videoWidth + 'x' + v.videoHeight +
          ' readyState=' + v.readyState +
          (v.error ? ' 错误=' + v.error.code : '');
      } catch (e) { return; }
      log('备用播放器状态：' + info + '（' + label + '）');
      try {
        if (!v.error && !v.paused && v.videoWidth === 0 && v.currentTime > 0.5) {
          state.decodeFails++;
          if (!tryFallback('有声音但没有画面')) {
            if (state.ui) state.ui.hint.textContent = '备用播放器 · 该清晰度无法显示画面，请手动换一个清晰度';
          }
        } else if (!v.error && v.paused && v.currentTime === 0) {
          showPlayBtn(); // 自动播放被浏览器拦截
        } else if (!v.error && !v.paused && v.videoWidth > 0 && v.currentTime > 0.5) {
          // 稳定播放后重置失败计数，避免累计 4 次后本页永久失去自动降级
          state.decodeFails = 0;
        }
      } catch (e) {}
    }, 6000);
  }

  /* ================= 停掉原生播放器 ================= */

  // 记录第一次被 neutralize 改动前的原生 video 状态，teardown 时还原
  function recordNative(v) {
    if (v.__dyHlsOrig) return v.__dyHlsOrig;
    const o = {
      muted: v.muted,
      volume: v.volume,
      srcObject: v.srcObject || null,
      hadSrcAttr: v.hasAttribute('src'),
      srcAttr: v.getAttribute('src'),
      styleVis: v.style.getPropertyValue('visibility'),
      styleVisPrio: v.style.getPropertyPriority('visibility')
    };
    v.__dyHlsOrig = o;
    state.nativeOrig.push({ el: v, orig: o });
    return o;
  }

  // 原生播放器和备用播放器互斥：
  // 站点会反复给原生 <video> 重新设置 blob 源并 play()，所以必须每轮都
  // 静音 + 暂停 + 清源；只暂停一次的话就会出现“备用播放器黑屏，但还有原生声音”。
  function neutralize() {
    if (!state.activated) return;
    let vs;
    try { vs = document.querySelectorAll('video'); } catch (e) { return; }
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      if (v.__dyHlsOwn) continue;
      const mine = state.container && state.container.contains(v);
      if (!mine && v !== state.orig) continue;
      recordNative(v);

      try { if (!v.muted) v.muted = true; } catch (e) {}
      try { if (v.volume !== 0) v.volume = 0; } catch (e) {}
      try { if (!v.paused) v.pause(); } catch (e) {}

      let had = false;
      try { if (v.srcObject) { v.srcObject = null; had = true; } } catch (e) {}
      try { if (v.getAttribute('src')) { v.removeAttribute('src'); had = true; } } catch (e) {}
      if (had) { try { v.load(); } catch (e) {} }

      try {
        if (v.style.getPropertyValue('visibility') !== 'hidden' ||
            v.style.getPropertyPriority('visibility') !== 'important') {
          v.style.setProperty('visibility', 'hidden', 'important');
        }
      } catch (e) {}
    }
  }

  /* ================= 生命周期 ================= */

  function activate(found) {
    if (state.activated) return;
    state.activated = true;
    state.orig = found.video || null;
    state.container = found.container;
    log('启用 HLS 备用播放器（' + (found.video ? '原生 15 秒未出画面' : '原生播放组件未就绪') + '）');
    injectCss();
    buildUI();
    neutralize();
    tidy();
    autoStart();
  }

  // 精确隐藏抖音播放器的加载遮罩
  function injectCss() {
    try {
      if (document.getElementById('dyhls-style')) return;
      const s = document.createElement('style');
      s.id = 'dyhls-style';
      s.textContent = '.douyin-player-loading,[class*="douyin-player-loading"]{display:none!important}';
      (document.head || document.documentElement).appendChild(s);
    } catch (e) {}
  }

  function teardown() {
    clearTimeout(state.hideTimer);
    clearTimeout(state.tidyTimer);
    (state.timers || []).forEach(function (id) { clearTimeout(id); });
    state.timers = [];
    abortMeasure();
    if (state.observer) { try { state.observer.disconnect(); } catch (e) {} state.observer = null; }
    (state.listeners || []).forEach(function (l) {
      try { l[0].removeEventListener(l[1], l[2], l[3]); } catch (e) {}
    });
    state.listeners = [];
    if (state.hls) { try { state.hls.destroy(); } catch (e) {} state.hls = null; }
    releaseVideo(state.video);
    if (state.overlay) { try { state.overlay.remove(); } catch (e) {} }
    state.overlay = null;
    if (state.stage) { try { state.stage.remove(); } catch (e) {} }
    state.stage = null;
    state.video = null;
    state.ui = null;
    state.playBtn = null;
    restoreIdlePopup();
    state.idlePaused = false;
    // 还原被 tidy 隐藏的节点样式和 DOM 篡改
    restoreAllStyles();
    // 还原被 neutralize 改动的原生 video
    (state.nativeOrig || []).forEach(function (item) {
      const v = item.el, o = item.orig;
      try { v.muted = o.muted; } catch (e) {}
      try { v.volume = o.volume; } catch (e) {}
      try { v.srcObject = o.srcObject; } catch (e) {}
      try {
        if (o.hadSrcAttr) v.setAttribute('src', o.srcAttr == null ? '' : o.srcAttr);
      } catch (e) {}
      try {
        if (o.styleVis) v.style.setProperty('visibility', o.styleVis, o.styleVisPrio);
        else v.style.removeProperty('visibility');
      } catch (e) {}
      try { delete v.__dyHlsOrig; } catch (e) { try { v.__dyHlsOrig = null; } catch (e2) {} }
    });
    state.nativeOrig = [];
    state.orig = null;
    state.container = null;
    const st = document.getElementById('dyhls-style');
    if (st) { try { st.remove(); } catch (e) {} }
  }

  function reset() {
    state.gen++;
    teardown();
    state.href = location.href;
    state.room = null;
    state.healthy = false;
    state.activated = false;
    state.lastKey = '';
    state.sawAt = 0;
    state.htmlTried = false;
    state.videoEl = null;
    state.videoAt = 0;
    state.decodeFails = 0;
    state.idlePaused = false;
    state.healthyBadAt = 0;
    state.nativeLastTime = 0;
    state.nativeProgressAt = 0;
    state.lastTidy = 0;
    state.tidyDirty = true;
    later(scanInline, 800);
    later(scanInline, 3000);
  }

  function rebuild() {
    const found = findPlayer();
    if (!found) return;
    const key = state.lastKey;
    teardown();
    state.orig = found.video || null;
    state.container = found.container;
    state.activated = true;
    injectCss();
    buildUI();
    neutralize();
    tidy();
    if (key && streamByKey(key)) startPlayback(key);
    else autoStart();
  }

  /* ================= 启动 ================= */

  window.addEventListener('DOMContentLoaded', function () {
    scanInline();
    later(scanInline, 2000);
    later(scanInline, 5000);
  });

  later(scanInline, 3000);
  setInterval(tick, 2000);
  setInterval(function () {
    if (!state.activated) return;
    neutralize();
    tidy();
    placeOverlay();
    checkIdlePopup();
  }, 800);
})();

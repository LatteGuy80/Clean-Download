// ==UserScript==
// @name         豆包无水印图片/视频下载（油猴版）
// @namespace    https://github.com/LatteGuy80/Clean-Download
// @version      1.0.6
// @description  复刻「豆包下载器」MV3 扩展：从豆包网页端数据流提取 image_ori_raw 无水印原图与 get_play_info 无水印视频，注入下载按钮
// @author       Clean-Download
// @match        https://www.doubao.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const PREFIX = '[DoubaoCleanDL]';
  const PLAY_INFO_URL = 'https://www.doubao.com/samantha/media/get_play_info';
  const PLAY_INFO_QUERY = 'aid=497858&device_platform=web&samantha_web=1&use-olympus-account=1&version_code=20800&pkg_type=release_version';
  const MAX_TEXT_LEN = 2 * 1024 * 1024;
  const STATIC_ASSET = /\.(js|mjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp4|m3u8|mp3|wav|zip)(\?|$)/i;
  const FEATURE_HINT = /image_ori_raw|image_thumb|rc_gen_image|patch_ops|patch_value|creation_block|downlink_body|_ROUTER_DATA|message_id|video_id|display_list|wanx_text_to_image|no_watermark|samantha\/media/i;
  const CONVERSATION_URL = /conversation|message|chat|completion|msg|thread|history|create|image|gen|video|downlink|media|task|ai_creation/i;
  const ICON_URL = /\/rc\/icon\/|\/icon\/|banner|skill\/recommend|config|telemetry|log|report|track/i;

  const imageDataMap = new Map();
  const messageToVid = new Map();
  const debugStats = { apiHits: 0, sseHits: 0, images: 0, videos: 0, buttons: 0, imgScanned: 0, wsFrames: 0 };
  const urlSamples = [];
  const fieldSamples = [];
  const imgSamples = [];
  const wsSamples = [];
  const routerDiagnostics = [];
  const GEN_IMAGE_HINT = /rc_gen_image|cgen_lwm3|image_ori_raw|_invisibleWatermark|no_watermark/i;

  const nativeFetch = window.fetch.bind(window);
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;

  function log(...args) { console.log(PREFIX, ...args); }

  function safe(fn) {
    try { return fn(); } catch (e) { console.warn(PREFIX, '内部异常已忽略:', e); }
  }

  function uuid() {
    return (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
      });
  }

  function shouldInspectUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (url.includes('doubao-dl') || url.includes('chrome-extension://')) return false;
    if (STATIC_ASSET.test(url)) return false;
    return /^https?:\/\//i.test(url);
  }

  function recordUrl(url, tag, ct) {
    if (!url || urlSamples.length >= 80) return;
    const short = url.length > 200 ? url.slice(0, 200) + '…' : url;
    const line = '[' + tag + '] ' + short + (ct ? '  (' + ct + ')' : '');
    if (urlSamples.includes(line)) return;
    urlSamples.push(line);
    renderSamples();
  }

  function isConversationUrl(url) {
    return CONVERSATION_URL.test(url || '') && !ICON_URL.test(url || '');
  }

  function recordImgSrc(img) {
    if (imgSamples.length >= 12 || !img.src || img.src.startsWith('data:')) return;
    if (!img.src.includes('rc_gen_image')) return;
    const line = img.src.slice(0, 600);
    if (imgSamples.includes(line)) return;
    imgSamples.push(line);
    renderSamples();
  }

  function recordFieldLine(line, limit) {
    if (fieldSamples.length >= (limit || 120)) return;
    if (fieldSamples.includes(line)) return;
    fieldSamples.push(line);
  }

  // 采集所有疑似生成图 URL 的真实字段路径（不限定接口白名单）
  function collectImageUrlPaths(node, path, depth, seen, budget) {
    if (fieldSamples.length >= 120 || !node || typeof node !== 'object' || depth > 14 || seen.has(node) || budget.n <= 0) return;
    seen.add(node);
    budget.n -= 1;
    if (Array.isArray(node)) {
      node.slice(0, 12).forEach(function (v, i) {
        collectImageUrlPaths(v, path + '[' + i + ']', depth + 1, seen, budget);
      });
      return;
    }
    Object.keys(node).forEach(function (k) {
      const v = node[k];
      const p = path + '.' + k;
      if (typeof v === 'string') {
        if (/^https?:\/\//.test(v) && GEN_IMAGE_HINT.test(v) && !/\/rc\/icon\//.test(v)) {
          recordFieldLine(p + ' = ' + v.slice(0, 300));
        } else if (v.length > 2 && v.length < 1000000 && (v.trim()[0] === '{' || v.trim()[0] === '[')) {
          try { collectImageUrlPaths(JSON.parse(v), p + '~JSON~', depth + 1, seen, budget); } catch (e) {}
        }
      } else if (v && typeof v === 'object') {
        collectImageUrlPaths(v, p, depth + 1, seen, budget);
      }
    });
  }

  function extractFileKey(url) {
    if (!url || typeof url !== 'string') return null;
    const m = url.match(/\/rc_gen_image\/([^?~]+)/);
    return m ? m[1] : null;
  }

  function urlKey(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const u = new URL(url, location.origin);
      return u.origin + u.pathname;
    } catch (e) {
      return url.split('?')[0];
    }
  }

  function expiresFromUrl(url) {
    const m = (url || '').match(/x-expires=(\d+)/);
    return m ? new Date(parseInt(m[1], 10) * 1000).toISOString() : null;
  }

  // ===== 图片提取 =====
  function registerImageData(data) {
    if (!data || !data.no_watermark_url) return false;
    const keys = [];
    const wmKey = extractFileKey(data.watermark_url);
    const rawKey = extractFileKey(data.no_watermark_url);
    if (wmKey) keys.push(wmKey);
    if (rawKey && rawKey !== wmKey) keys.push(rawKey);
    if (!keys.length) {
      keys.push(urlKey(data.watermark_url), urlKey(data.no_watermark_url));
    }
    keys.filter(Boolean).forEach(function (k) { imageDataMap.set(k, data); });
    debugStats.images += 1;
    return true;
  }

  function extractFromCreations(creations) {
    if (!Array.isArray(creations)) return;
    let added = 0;
    for (const c of creations) {
      const image = c && c.image;
      const raw = image && image.image_ori_raw;
      if (raw && raw.url) {
        const data = {
          no_watermark_url: raw.url,
          watermark_url: (image.image_thumb && image.image_thumb.url) || '',
          expires_at: expiresFromUrl(raw.url),
          width: raw.width || null,
          height: raw.height || null,
        };
        if (registerImageData(data)) added += 1;
      }
    }
    if (added) {
      log('捕获无水印原图，本次新增:', added, '累计:', imageDataMap.size);
      renderHud();
    }
  }

  function deepScanForImages(node, depth, seen, budget) {
    if (!node || typeof node !== 'object' || depth > 14 || seen.has(node) || budget.n <= 0) return;
    seen.add(node);
    budget.n -= 1;
    if (Array.isArray(node)) {
      node.forEach(function (item) { deepScanForImages(item, depth + 1, seen, budget); });
      return;
    }
    const raw = node.image && node.image.image_ori_raw;
    if (raw && raw.url) {
      extractFromCreations([node]);
    }
    Object.keys(node).forEach(function (k) {
      const v = node[k];
      if (typeof v === 'string') {
        const t = v.trim();
        if (t.length > 2 && t.length < MAX_TEXT_LEN && (t[0] === '{' || t[0] === '[')) {
          try { deepScanForImages(JSON.parse(t), depth + 1, seen, budget); } catch (e) {}
        }
      } else if (v && typeof v === 'object') {
        deepScanForImages(v, depth + 1, seen, budget);
      }
    });
  }

  // ===== 视频 vid 提取 =====
  function findVidInObject(node, depth, seen) {
    if (!node || typeof node !== 'object' || depth > 12 || (seen && seen.has(node))) return null;
    seen = seen || new Set();
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        const v = findVidInObject(item, depth + 1, seen);
        if (v) return v;
      }
      return null;
    }
    const candidate = node.vid || node.video_id;
    if (typeof candidate === 'string' && candidate.startsWith('v0')) return candidate;
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (typeof v === 'string') {
        const t = v.trim();
        if (t.length > 2 && t.length < 200000 && (t[0] === '{' || t[0] === '[')) {
          try {
            const r = findVidInObject(JSON.parse(t), depth + 1, seen);
            if (r) return r;
          } catch (e) {}
        }
      } else if (v && typeof v === 'object') {
        const r = findVidInObject(v, depth + 1, seen);
        if (r) return r;
      }
    }
    return null;
  }

  let routerDiagDone = false;
  let routerAbsentLogged = false;
  let lastRouterRef = null;
  function scanRouterData() {
    const router = window._ROUTER_DATA;
    if (!router) {
      if (!routerAbsentLogged && document.readyState === 'complete') {
        routerDiagnostics.push('window._ROUTER_DATA 当前不存在');
        routerAbsentLogged = true;
        renderSamples();
      }
      return;
    }
    if (!routerDiagDone) routerDiagnostics.push('window._ROUTER_DATA 可读取');
    const chatLayout = router.loaderData && router.loaderData.chat_layout;
    const cells = (chatLayout && chatLayout.trimmedChainRecentConvCells) || [];
    if (!routerDiagDone) {
      routerDiagDone = true;
      routerDiagnostics.push('window._ROUTER_DATA 存在; 顶层键: ' + Object.keys(router).slice(0, 20).join(','));
      routerDiagnostics.push('loaderData 键: ' + (router.loaderData ? Object.keys(router.loaderData).slice(0, 30).join(',') : '无'));
      routerDiagnostics.push('chat_layout 键: ' + (chatLayout ? Object.keys(chatLayout).slice(0, 30).join(',') : '无'));
      routerDiagnostics.push('trimmedChainRecentConvCells 数量: ' + cells.length);
      const scriptIds = Array.from(document.querySelectorAll('script[id]')).map(function (s) { return s.id; }).slice(0, 30);
      routerDiagnostics.push('script[id]: ' + scriptIds.join(','));
      let html = '';
      try { html = document.documentElement.outerHTML || ''; } catch (e) {}
      routerDiagnostics.push('HTML 含 image_ori_raw: ' + html.includes('image_ori_raw') +
        ' | 含 cgen_lwm3: ' + html.includes('cgen_lwm3') +
        ' | 含 _ROUTER_DATA: ' + html.includes('_ROUTER_DATA') +
        ' | 长度: ' + html.length);
      renderSamples();
    }
    if (router !== lastRouterRef) {
      lastRouterRef = router;
      safe(function () { collectImageUrlPaths(router, '$._ROUTER_DATA', 0, new Set(), { n: 40000 }); });
      safe(function () { deepScanForImages(router, 0, new Set(), { n: 40000 }); });
      renderHud();
    }
    let count = 0;
    for (const cell of cells) {
      const messages = (cell.conversation && cell.conversation.messages) || [];
      for (const msg of messages) {
        const mid = String(msg.message_id || '').trim();
        const vid = findVidInObject(msg, 0, new Set());
        if (vid && mid && mid !== '0') {
          messageToVid.set(mid, vid);
          count += 1;
        }
      }
    }
    if (count) {
      log('从 _ROUTER_DATA 提取 vid 映射:', count);
      scheduleScan();
    }
  }

  function patchOpsFromString(text) {
    const m = text.match(/"patch_ops"\s*:\s*"(\[.*?\])"/);
    if (!m) return null;
    try { return JSON.parse(m[1].replace(/\\"/g, '"')); } catch (e) { return null; }
  }

  function collectFieldSamples(node, path, depth, seen, budget) {
    if (fieldSamples.length >= 120 || !node || typeof node !== 'object' || depth > 10 || seen.has(node) || budget.n <= 0) return;
    seen.add(node);
    budget.n -= 1;
    if (Array.isArray(node)) {
      node.slice(0, 5).forEach(function (v, i) {
        collectFieldSamples(v, path + '[' + i + ']', depth + 1, seen, budget);
      });
      return;
    }
    Object.keys(node).forEach(function (k) {
      const v = node[k];
      const p = path + '.' + k;
      if (typeof v === 'string' && /^https?:\/\//.test(v) && /\.(png|jpe?g|webp)|rc_gen_image|image|video/i.test(v) && !ICON_URL.test(v)) {
        const line = p + ' = ' + v.slice(0, 170);
        if (!fieldSamples.includes(line)) fieldSamples.push(line);
      } else if (typeof v === 'string' && v.length > 2 && v.length < 200000 && (v.trim()[0] === '{' || v.trim()[0] === '[')) {
        try { collectFieldSamples(JSON.parse(v), p + '~JSON~', depth + 1, seen, budget); } catch (e) {}
      } else if (v && typeof v === 'object') {
        collectFieldSamples(v, p, depth + 1, seen, budget);
      }
    });
  }

  function ingestPayload(obj, url) {
    if (!obj || typeof obj !== 'object') return;
    safe(function () { collectImageUrlPaths(obj, '$', 0, new Set(), { n: 20000 }); });
    if (fieldSamples.length < 120 && (!url || isConversationUrl(url))) {
      safe(function () { collectFieldSamples(obj, '$', 0, new Set(), { n: 3000 }); });
    }
    deepScanForImages(obj, 0, new Set(), { n: 20000 });
    const patchOps = obj.patch_ops || null;
    const msgs = obj.messages || (obj.downlink_body && obj.downlink_body.pull_singe_chain_downlink_body &&
      obj.downlink_body.pull_singe_chain_downlink_body.messages) || [];
    [].concat(patchOps || [], msgs || []).forEach(function (m) {
      const mid = String((m && m.message_id) || '').trim();
      const vid = findVidInObject(m, 0, new Set());
      if (vid && mid && mid !== '0') messageToVid.set(mid, vid);
    });
  }

  function ingestText(text, url) {
    if (typeof text !== 'string' || !text || text.length > MAX_TEXT_LEN) return;
    const trimmed = text.trim();
    const candidates = [];
    if (trimmed[0] === '{' || trimmed[0] === '[') {
      candidates.push(trimmed);
    } else if (text.includes('data:')) {
      text.split('\n').forEach(function (line) {
        const t = line.trim();
        if (t.startsWith('data:')) {
          const d = t.slice(5).trim();
          if (d[0] === '{' || d[0] === '[') candidates.push(d);
        }
      });
    }
    for (const candidate of candidates) {
      safe(function () {
        const obj = JSON.parse(candidate);
        ingestPayload(obj, url);
      });
    }
    renderHud();
    scheduleScan();
  }

  // ===== 无水印视频链接 =====
  function toNoWatermark(url) {
    if (!url || typeof url !== 'string') return '';
    return url.replace(/lr=[^&]+/g, 'lr=video_gen_no_watermark');
  }

  async function callGetPlayInfo(vid) {
    const url = PLAY_INFO_URL + '?' + PLAY_INFO_QUERY + '&web_tab_id=' + uuid();
    const res = await nativeFetch(url, {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
        'agw-js-conv': 'str',
        'origin': location.origin,
        'referer': location.href,
      },
      credentials: 'include',
      body: JSON.stringify({ key: vid, type: 'video' }),
    });
    const json = await res.json();
    if (json.code !== 0) throw new Error('get_play_info 错误: code=' + json.code + ', msg=' + (json.msg || '未知'));
    const data = json.data;
    if (!data) throw new Error('get_play_info 响应无 data');
    const original = data.original_media_info;
    if (original && original.main_url) {
      return {
        mainUrl: toNoWatermark(original.main_url),
        backupUrl: toNoWatermark(original.backup_url || ''),
        width: original.width || null,
        height: original.height || null,
        definition: original.definition || (data.video_info && data.video_info.definition) || 'unknown',
      };
    }
    console.warn(PREFIX, '未找到 original_media_info，尝试 play_infos');
    const infos = data.play_infos || (data.play_info ? [data.play_info] : []);
    const first = infos[0];
    if (!first || !first.main) throw new Error('未找到视频播放地址');
    return {
      mainUrl: toNoWatermark(first.main),
      backupUrl: toNoWatermark(first.backup || ''),
      width: first.width || null,
      height: first.height || null,
      definition: first.definition || 'unknown',
    };
  }

  // ===== 网络 hook：只观察，绝不替换页面拿到的 Response =====
  function observeSseStream(body, url) {
    let reader;
    try { reader = body.getReader(); } catch (e) { return; }
    const decoder = new TextDecoder();
    let buffer = '';
    let record = '';
    function pump() {
      reader.read().then(function (result) {
        if (result.done) return;
        const chunk = decoder.decode(result.value, { stream: true });
        if (!record) {
          record = '1';
          recordUrl(url, 'SSE');
        }
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        let dataLines = [];
        lines.forEach(function (line) {
          const t = line.trim();
          if (t.startsWith('data:')) dataLines.push(t.slice(5).trim());
          else if (t === '' && dataLines.length) {
            safe(function () { ingestText(dataLines.join('\n'), url); });
            debugStats.sseHits += 1;
            dataLines = [];
          }
        });
        if (dataLines.length) safe(function () { ingestText(dataLines.join('\n'), url); });
        pump();
      }).catch(function () {});
    }
    pump();
  }

  function handleResponse(url, response) {
    if (!shouldInspectUrl(url) || !response) return response;
    debugStats.apiHits += 1;
    safe(function () {
      const ct = (response.headers && response.headers.get && response.headers.get('content-type')) || '';
      if (!response.clone) return;
      const copy = response.clone();
      if (ct.includes('text/event-stream') && copy.body && copy.body.getReader) {
        debugStats.sseHits += 1;
        observeSseStream(copy.body, url);
      } else if (copy.text) {
        recordUrl(url, 'JSON', ct);
        copy.text().then(function (text) {
          if (text.length > MAX_TEXT_LEN) return;
          ingestText(text, url);
        }).catch(function () {});
      }
    });
    return response;
  }

  if (!window.fetch.__doubaoCleanHooked) {
    const wrappedFetch = function (...args) {
      const req = args[0];
      const url = typeof req === 'string' ? req : (req && req.url) || '';
      return nativeFetch.apply(this, args).then(function (response) {
        return handleResponse(url, response);
      });
    };
    wrappedFetch.__doubaoCleanHooked = true;
    window.fetch = wrappedFetch;
  }

  if (!XMLHttpRequest.prototype.open.__doubaoCleanHooked) {
    const wrappedOpen = function (method, url, ...rest) {
      this.__doubaoCleanUrl = typeof url === 'string' ? url : String(url);
      return nativeOpen.call(this, method, url, ...rest);
    };
    wrappedOpen.__doubaoCleanHooked = true;
    XMLHttpRequest.prototype.open = wrappedOpen;

    const wrappedSend = function (...args) {
      const xhr = this;
      safe(function () {
        xhr.addEventListener('load', function () {
          safe(function () {
            const url = xhr.__doubaoCleanUrl || '';
            if (!shouldInspectUrl(url)) return;
            debugStats.apiHits += 1;
            // responseType='json' 时 response 已是对象；''/'text' 时用 responseText
            if (xhr.responseType === 'json' && xhr.response && typeof xhr.response === 'object') {
              recordUrl(url, 'XHR-JSON');
              ingestPayload(xhr.response, url);
              renderHud();
              scheduleScan();
            } else if (!xhr.responseType || xhr.responseType === 'text') {
              recordUrl(url, 'XHR');
              if (!xhr.responseText) return;
              ingestText(xhr.responseText, url);
            } else if (xhr.response && typeof xhr.response === 'object') {
              recordUrl(url, 'XHR-OBJ');
              ingestPayload(xhr.response, url);
              renderHud();
              scheduleScan();
            }
          });
        });
      });
      return nativeSend.apply(this, args);
    };
    wrappedSend.__doubaoCleanHooked = true;
    XMLHttpRequest.prototype.send = wrappedSend;
  }

  // ===== WebSocket 只观察，不替换行为 =====
  if (typeof window.WebSocket === 'function' && !window.WebSocket.__doubaoCleanHooked) {
    const NativeWS = window.WebSocket;
    const WrappedWS = function (url, protocols) {
      const ws = protocols === undefined ? new NativeWS(url) : new NativeWS(url, protocols);
      safe(function () {
        const wsUrl = String(url || '');
        if (wsSamples.length < 40) wsSamples.push('[WS] ' + wsUrl.slice(0, 200));
        ws.addEventListener('message', function (ev) {
          safe(function () {
            debugStats.wsFrames += 1;
            const data = ev && ev.data;
            if (typeof data === 'string' && data.length < MAX_TEXT_LEN) {
              ingestText(data, wsUrl);
            }
            renderHud();
          });
        });
      });
      return ws;
    };
    WrappedWS.prototype = NativeWS.prototype;
    try {
      Object.getOwnPropertyNames(NativeWS).forEach(function (k) {
        if (!/^[A-Z_]+$/.test(k)) return;
        WrappedWS[k] = NativeWS[k];
      });
    } catch (e) {}
    WrappedWS.__doubaoCleanHooked = true;
    window.WebSocket = WrappedWS;
  }

  // ===== 下载 =====
  function saveBlob(blob, filename) {
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 2000);
  }

  function downloadFilename(url, fallback) {
    const m = (url || '').match(/\/rc_gen_image\/([^?~]+)/);
    if (m) {
      const extMatch = m[1].match(/\.(png|jpe?g|webp|gif)$/i);
      return 'doubao_' + m[1].replace(/\.(png|jpe?g|webp|gif)$/i, '') + (extMatch ? extMatch[0].toLowerCase() : '.png');
    }
    return fallback || ('doubao_' + Date.now() + '.png');
  }

  async function downloadFile(url, filename) {
    if (!url) return false;
    let isCrossOrigin = false;
    try { isCrossOrigin = new URL(url, location.origin).origin !== location.origin; } catch (e) {}
    // 签名图 CDN 返回 ACAO:* 且无 Allow-Credentials，带 Cookie 会触发 CORS 失败
    const options = {
      credentials: isCrossOrigin ? 'omit' : 'include',
      referrerPolicy: 'strict-origin-when-cross-origin',
    };
    if (isCrossOrigin) options.mode = 'cors';
    try {
      const res = await nativeFetch(url, options);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      saveBlob(await res.blob(), filename);
      log('已下载:', filename, url);
      return true;
    } catch (e) {
      if (typeof GM_download === 'function') {
        try {
          GM_download({ url: url, name: filename, saveAs: true });
          log('已通过 GM_download 下载:', filename);
          return true;
        } catch (e2) { console.warn(PREFIX, 'GM_download 失败:', e2); }
      }
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      console.warn(PREFIX, 'Blob 下载失败，已回退直链:', e);
      return false;
    }
  }

  // ===== 按钮注入 =====
  const DOWNLOAD_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

  function injectStyles() {
    if (document.getElementById('doubao-dl-styles')) return;
    const style = document.createElement('style');
    style.id = 'doubao-dl-styles';
    style.textContent = [
      '.doubao-dl-btn {',
      'position:absolute; bottom:10px; right:10px; z-index:2147483647;',
      'display:inline-flex; align-items:center; gap:5px; padding:6px 12px;',
      'background:rgba(0,0,0,0.62); color:#fff; border:none; border-radius:8px;',
      'font-size:12px; font-weight:500; cursor:pointer; backdrop-filter:blur(6px);',
      'line-height:1; white-space:nowrap; pointer-events:all; user-select:none;',
      '}',
      '.doubao-dl-btn:hover:not(:disabled) { background:rgba(0,0,0,0.82); }',
      '.doubao-dl-btn:disabled { cursor:not-allowed; opacity:0.75; }',
      '.doubao-dl-btn.doubao-dl-success { background:rgba(16,185,129,0.85); }',
      '.doubao-dl-btn.doubao-dl-error { background:rgba(239,68,68,0.82); }',
      '.doubao-dl-btn svg { flex-shrink:0; }',
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function makeButton(container, label, onClick) {
    if (container.dataset && container.dataset.doubaoCleanInjected) return null;
    if (container.dataset) container.dataset.doubaoCleanInjected = '1';
    try {
      if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    } catch (e) {}
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'doubao-dl-btn';
    btn.innerHTML = DOWNLOAD_ICON + ' ' + label;
    btn.addEventListener('click', async function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      btn.disabled = true;
      btn.innerHTML = '下载中...';
      try {
        const ok = await onClick(btn);
        btn.classList.add(ok ? 'doubao-dl-success' : 'doubao-dl-error');
        btn.innerHTML = ok ? '✓ 已下载' : '失败，点击重试';
      } catch (e) {
        btn.classList.add('doubao-dl-error');
        btn.innerHTML = '失败，点击重试';
        console.error(PREFIX, e);
      }
      setTimeout(function () {
        btn.disabled = false;
        btn.classList.remove('doubao-dl-success', 'doubao-dl-error');
        btn.innerHTML = DOWNLOAD_ICON + ' ' + label;
      }, 2500);
    });
    container.appendChild(btn);
    debugStats.buttons += 1;
    renderHud();
    return btn;
  }

  function tryInjectForImg(img) {
    if (!img.src || img.src.startsWith('data:') || (img.dataset && img.dataset.doubaoInjected)) return;
    debugStats.imgScanned += 1;
    const key = extractFileKey(img.src);
    const data = key && imageDataMap.get(key);
    if (!data) return;
    if (img.dataset) img.dataset.doubaoInjected = '1';
    let host = img.parentElement;
    for (let i = 0; i < 6 && host && host !== document.body; i++) {
      const rect = host.getBoundingClientRect();
      if (rect.width >= 100 && rect.height >= 80) break;
      host = host.parentElement;
    }
    if (!host || host === document.body) {
      host = img.parentElement || img;
      host.style.position = 'relative';
    }
    makeButton(host, '下载原图', function () {
      return downloadFile(data.no_watermark_url, downloadFilename(data.no_watermark_url, 'doubao_clean_' + Date.now() + '.png'));
    });
  }

  function findMessageId(el) {
    let node = el;
    for (let i = 0; i < 20 && node && node !== document.body; i++) {
      const ds = node.dataset;
      if (ds) {
        if (ds.messageId) return ds.messageId;
        if (ds.message_id) return ds.message_id;
      }
      node = node.parentElement;
    }
    return null;
  }

  function tryInjectForVideo(el) {
    if (!el.className || typeof el.className !== 'string' || !el.className.includes('block-video')) return;
    if (el.dataset && el.dataset.doubaoVideoInjected) return;
    if (!(el.querySelector('[class*="cover-"]') || el.querySelector('[class*="video-player"]') ||
      el.querySelector('[class*="play-icon"]'))) return;
    const messageId = findMessageId(el);
    if (!messageId) return;
    const key = messageToVid.get(messageId);
    if (!key) return;
    if (el.dataset) el.dataset.doubaoVideoInjected = '1';
    makeButton(el, '下载视频', async function () {
      const playInfo = await callGetPlayInfo(key);
      log('视频无水印链接获取成功:', playInfo.mainUrl);
      let ok = await downloadFile(playInfo.mainUrl, 'doubao_video_' + Date.now() + '.mp4');
      if (!ok && playInfo.backupUrl) ok = await downloadFile(playInfo.backupUrl, 'doubao_video_' + Date.now() + '.mp4');
      return ok;
    });
    debugStats.videos += 1;
  }

  function scan() {
    safe(function () {
      document.querySelectorAll('img').forEach(function (img) {
        if (img.src && (img.src.includes('rc_gen_image') || (img.naturalWidth || 0) >= 300)) recordImgSrc(img);
        tryInjectForImg(img);
      });
      document.querySelectorAll('[class*="block-video"]').forEach(tryInjectForVideo);
    });
    renderHud();
  }

  // ===== 诊断条与样本面板：功能代码完整保留，前端默认不显示；排障时把 SHOW_DIAG_HUD 改为 true 即可恢复 =====
  // 文本缓存用于避免自身写入触发 MutationObserver 死循环
  const SHOW_DIAG_HUD = false;
  let hud = null;
  let samples = null;
  let lastHudText = '';
  let lastSamplesText = '';

  function renderHud() {
    if (!hud) return;
    const text = 'DoubaoCleanDL | api:' + debugStats.apiHits +
      ' | SSE:' + debugStats.sseHits +
      ' | 原图:' + debugStats.images +
      ' | vid:' + messageToVid.size +
      ' | 按钮:' + debugStats.buttons +
      ' | 数据图:' + fieldSamples.length +
      ' | WS:' + debugStats.wsFrames;
    if (text === lastHudText) return;
    lastHudText = text;
    hud.textContent = text;
  }

  function renderSamples() {
    if (!samples || samples.style.display === 'none') return;
    const parts = urlSamples.slice();
    if (wsSamples.length) {
      parts.push('--- WebSocket ---');
      parts.push.apply(parts, wsSamples);
    }
    if (routerDiagnostics.length) {
      parts.push('--- 路由诊断 ---');
      parts.push.apply(parts, routerDiagnostics);
    }
    if (fieldSamples.length) {
      parts.push('--- 图片字段样本 ---');
      parts.push.apply(parts, fieldSamples);
    }
    if (imgSamples.length) {
      parts.push('--- 页面大图样本 ---');
      parts.push.apply(parts, imgSamples);
    }
    const text = parts.join('\n');
    if (text === lastSamplesText) return;
    lastSamplesText = text;
    samples.value = text;
    samples.textContent = text;
  }

  function initHud() {
    if (!SHOW_DIAG_HUD) return;
    if (hud || !document.body || document.getElementById('doubao-clean-hud')) return;
    hud = document.createElement('div');
    hud.id = 'doubao-clean-hud';
    hud.style.cssText = [
      'position:fixed', 'bottom:12px', 'left:12px', 'z-index:2147483647',
      'padding:6px 10px', 'border-radius:6px', 'background:rgba(20,20,20,0.78)',
      'color:#fff', 'font:12px/1.4 monospace', 'cursor:pointer', 'pointer-events:auto',
    ].join(';');
    hud.title = '点击展开/收起请求样本';
    hud.addEventListener('click', function () {
      if (!samples) return;
      samples.style.display = samples.style.display === 'none' ? 'block' : 'none';
      renderSamples();
    });
    document.body.appendChild(hud);

    samples = document.createElement('textarea');
    samples.id = 'doubao-clean-samples';
    samples.readOnly = true;
    samples.style.cssText = [
      'position:fixed', 'bottom:44px', 'left:12px', 'width:680px', 'height:220px',
      'z-index:2147483647', 'padding:8px', 'border:1px solid #444', 'border-radius:6px',
      'background:rgba(15,15,15,0.92)', 'color:#9fe8ff', 'font:11px/1.4 monospace',
      'display:none', 'resize:both', 'pointer-events:auto',
    ].join(';');
    document.body.appendChild(samples);
    renderHud();
    renderSamples();
  }

  let scanTimer = null;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(function () {
      scanTimer = null;
      safe(scan);
    }, 120);
  }

  function isOurNode(node) {
    if (!node) return false;
    if (node.id === 'doubao-clean-hud' || node.id === 'doubao-clean-samples' || node.id === 'doubao-dl-styles') return true;
    if (node.className && typeof node.className === 'string' && node.className.includes('doubao-dl-btn')) return true;
    return false;
  }

  function init() {
    safe(injectStyles);
    safe(initHud);
    safe(scanRouterData);
    safe(scan);
    const root = document.body || document.documentElement;
    if (!root || typeof MutationObserver !== 'function') return;
    let busy = false;
    let observer = null;
    observer = new MutationObserver(function (records) {
      if (busy) return;
      // 忽略脚本自身注入/更新引起的 mutation，并清空积压记录
      if (records.length && records.every(function (r) { return isOurNode(r.target); })) {
        observer.takeRecords();
        return;
      }
      busy = true;
      try {
        observer.takeRecords();
        safe(injectStyles);
        safe(initHud);
        safe(scanRouterData);
        safe(scan);
      } finally {
        observer.takeRecords();
        busy = false;
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    setInterval(function () { safe(scan); }, 2000);
  }

  window.__doubaoDlDebug = function () {
    return {
      stats: Object.assign({}, debugStats),
      imageMapSize: imageDataMap.size,
      vidMapSize: messageToVid.size,
      sampleImages: Array.from(imageDataMap.values()).slice(0, 3),
      urlSamples: urlSamples.slice(),
      fieldSamples: fieldSamples.slice(),
      imgSamples: imgSamples.slice(),
      wsSamples: wsSamples.slice(),
      routerDiagnostics: routerDiagnostics.slice(),
      callGetPlayInfo: callGetPlayInfo,
      ingestText: ingestText,
      shouldInspectUrl: shouldInspectUrl,
    };
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { safe(init); });
  } else {
    safe(init);
  }
  log('脚本已启动 v1.0.6，等待豆包数据流');
})();

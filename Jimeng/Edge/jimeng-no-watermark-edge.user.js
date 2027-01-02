// ==UserScript==
// @name         即梦AI 原图下载（Edge油猴版）
// @namespace    https://github.com/LatteGuy80/Clean-Download
// @version      0.4.3
// @description  【Edge 篡改猴专用】仅在即梦AI画布页（/ai-tool/ai-canvas/*）生效：识别不带 _mark 水印模板的原始尺寸干净图（aigc_resize:0:0.image），通过画布节点+resourceId 映射并在独立固定浮层注入「下载 PNG」按钮（避开 GPU 混合渲染导致节点 DOM 隐藏/卸载）；源图为 JPEG 时在浏览器端无损转存为 PNG
// @author       Clean-Download
// @match        https://jimeng.jianying.com/ai-tool/ai-canvas*
// @match        https://dreamina.jianying.com/ai-tool/ai-canvas*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const PREFIX = '[JimengCleanDL]';
  const MAX_TEXT_LEN = 2 * 1024 * 1024;
  const STATIC_ASSET = /\.(js|mjs|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp4|m3u8|mp3|wav|zip)(\?|$)/i;
  const IMAGE_URL_HINT = /https?:\/\/[^\s"'<>]+\.(png|jpe?g|webp|gif|image)(\?|$)|https?:\/\/[^\s"'<>]+(image|img|cover|poster|asset|tos-cn|byteimg|tencentcloud)[^\s"'<>]*/i;
  const EXCLUDE_IMG = /\/rc\/icon\/|\/icon\/|\/avatar\/|user-avatar|intro\.|logo|sprite|placeholder|emoji|badge|\.svg(\?|$)/i;
  const ITEM_ARRAY_KEY = /^(image_infos|image_list|images|item_list|items|large_images|creation_list|data_list|records)$/i;
  const MAP_KEY = /^(cover_url_map|image_url_map|url_map|download_map|size_map|resolution_map|url_pack|resolution_source)$/i;
  // 实测：模板名含 _mark 的是服务端烧入「AI生成」明水印的版本（aigc_resize_mark / busi_resize_mark）；
  // 不带 _mark 的 aigc_resize / resize 是服务端已签名的干净原图，改 URL 字符串去 _mark 会导致签名 403。
  const MARK_TEMPLATE = /(_mark:|_lwm\b|lwm\d|~tplv-[^~]*-mark|ai_resize_mark|busi_resize_mark)/i;
  // 实测：~tplv-*-aigc_resize:0:0.image 是服务端签名的原始尺寸图（3024x1296，JPEG），
  // 而 aigc_resize:1920:1920.webp 是限宽缩略版（1920x823）；:0:0 表示不缩放，必须最高优先级。
  // 服务端签名与模板严格绑定，手改 .image / _mark 一律 403；带 _mark 的 PNG（busi_resize_mark:0:0.png）
  // 虽是 PNG 但烧入水印，因此无水印 PNG 只能在服务端下发时才能直下，否则由脚本无损转存。
  const ORIGINAL_SIZE_TEMPLATE = /~tplv-[^~]*resize:0:0\.(image|png|jpe?g|webp)|~tplv-[^~]*original(?:[:.]|$)|[?&]original=1/i;
  const NATIVE_PNG_TEMPLATE = /~tplv-[^~]*(?:resize|original)[^?]*\.png(?:\?|$)|[?&](?:format|attname)=png/i;
  const PERMISSION_NOTE = '即梦水印规则：仅画布页生效，只下载不带 _mark 模板的干净原图（实测无「AI生成」明水印）。服务端无水印原始尺寸源为 JPEG（3024x1296），脚本会在浏览器端无损转存为 PNG（不二次有损压缩，像素不变）；若后续服务端下发无水印 PNG 签名则直接下载。生成页接口若仅下发 aigc_resize_mark，请点「在画布中编辑」，在画布页面点本脚本的「下载 PNG」。';

  const imageEntries = new Map();
  const resourceUriMap = new Map(); // resourceId -> image.uri，用于把画布节点映射到已捕获的原图条目
  const debugStats = { apiHits: 0, sseHits: 0, entries: 0, downloadable: 0, buttons: 0, imgScanned: 0 };
  const overlayStateByNode = new Map(); // nodeId -> { id, btn, entry, anchor }
  let overlayRoot = null;
  let overlayRaf = null;
  const KEY_URL = /export|download|item_info|get_local_item_list|canvas|watermark|submit|task_result|resource/i;
  const KEY_FIELD = /download|export|watermark|no_watermark|original|origin_url|url_map|lwm/i;
  const urlSamples = [];
  const keyUrlSamples = [];
  const fieldSamples = [];
  const keyFieldSamples = [];
  const imgSamples = [];
  const routerDiagnostics = [];

  const nativeFetch = window.fetch.bind(window);
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;

  function log(...args) { console.log(PREFIX, ...args); }
  function safe(fn) {
    try { return fn(); } catch (e) { console.warn(PREFIX, '内部异常已忽略:', e); }
  }

  // 按钮只允许出现在画布页；首页/生成页/作品页等一律不注入
  const CANVAS_PATH = /\/ai-tool\/ai-canvas(?:\/|\?|#|$)/i;
  function isCanvasPage() {
    const href = (location && location.href) || '';
    return /^https?:\/\/(jimeng|dreamina)\.jianying\.com/i.test(href) && CANVAS_PATH.test(href);
  }

  // ===== URL 工具与打分 =====
  function shouldInspectUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (url.includes('jimeng-dl') || /^(chrome|edge)-extension:\/\//i.test(url)) return false;
    if (STATIC_ASSET.test(url)) return false;
    return /^https?:\/\//i.test(url);
  }

  function isImageUrl(url) {
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    if (EXCLUDE_IMG.test(url)) return false;
    return IMAGE_URL_HINT.test(url);
  }

  function stripNoWatermark(p) {
    return p.replace(/no_?watermark|unwatermark|without_watermark|watermark_free|watermark-free|remove_?watermark|no_mark/g, '');
  }

  function scoreCandidate(url, path) {
    const p = ((path || '') + ' ' + (url || '')).toLowerCase();
    const clean = stripNoWatermark(p);
    let s = 0;
    if (MARK_TEMPLATE.test(url || '') || MARK_TEMPLATE.test(path || '')) s -= 400;
    if (ORIGINAL_SIZE_TEMPLATE.test(url || '') || ORIGINAL_SIZE_TEMPLATE.test(path || '')) s += 400;
    // 同等条件下优先原生 PNG（服务端若下发无水印 PNG 签名则自动胜出）
    if (!MARK_TEMPLATE.test(url || '') && NATIVE_PNG_TEMPLATE.test(url || '')) s += 60;
    if (/no_watermark|nowatermark|unwatermark|without_watermark|watermark_free|no_mark/.test(clean)) s += 200;
    if (/aigc_resize|~tplv-[^~]*-resize:|original|download_?url|origin_?url|raw_?url|large_images|\braw\b/.test(clean)) s += 150;
    if (/\b4096\b|\b4k\b|\b3840\b|\b2400\b|\b2048\b|super_?hd/.test(clean)) s += 70;
    if (/\b1920\b|\b1440\b/.test(clean)) s += 55;
    if (/\b1080\b|\b2k\b|\b1024\b|hd\b/.test(clean)) s += 40;
    if (/\b720\b/.test(clean)) s += 15;
    if (/watermark|_lwm|lwm|brand_wm|cd=0%7c0%7c1%7c3|preview|thumb|compress|qvalue|format,webp/.test(clean)) s -= 90;
    if (/\.svg(\?|$)/i.test(url)) s -= 1000;
    return s;
  }

  function hasDownloadGradeHint(url, path) {
    const p = stripNoWatermark(((path || '') + ' ' + (url || '')).toLowerCase());
    return ORIGINAL_SIZE_TEMPLATE.test(url || '') ||
      /aigc_resize|~tplv-[^~]*-resize:|no_watermark|nowatermark|original|download_?url|origin_?url|raw_?url|large_images|\b4096\b|\b2400\b|\b1920\b|\b4k\b|\b3840\b/.test(p);
  }

  function hasWatermarkHint(url, path) {
    const p = ((path || '') + ' ' + (url || '')).toLowerCase();
    return MARK_TEMPLATE.test(url || '') || MARK_TEMPLATE.test(path || '') ||
      /watermark|_lwm|lwm|brand_wm|cd=0%7c0%7c1%7c3/.test(stripNoWatermark(p));
  }

  function extractId(url) {
    if (!url || typeof url !== 'string') return '';
    const hex = url.match(/[0-9a-f]{16,}/i);
    if (hex) return hex[0].toLowerCase();
    const longNum = url.match(/\b(\d{12,})\b/);
    if (longNum) return longNum[1];
    try {
      const u = new URL(url, location.origin);
      const seg = u.pathname.split('/').filter(Boolean).pop() || '';
      return seg.replace(/\.(png|jpe?g|webp|gif)$/i, '').replace(/[~_].*$/, '').toLowerCase();
    } catch (e) {
      return url.split('?')[0].split('/').pop().toLowerCase();
    }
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

  function recordUrl(url, tag, ct) {
    if (!url) return;
    const short = url.length > 200 ? url.slice(0, 200) + '…' : url;
    const line = '[' + tag + '] ' + short + (ct ? '  (' + ct + ')' : '');
    const target = KEY_URL.test(url) ? keyUrlSamples : urlSamples;
    if (target.length >= 60 || target.includes(line)) return;
    target.push(line);
    renderSamples();
  }

  function recordFieldLine(line, limit) {
    const target = KEY_FIELD.test(line) ? keyFieldSamples : fieldSamples;
    if (target.length >= (limit || 80)) return;
    if (target.includes(line)) return;
    target.push(line);
    renderSamples();
  }

  function collectImageUrls(node, path, out, depth, seen, budget) {
    if (!node || typeof node !== 'object' || depth > 10 || seen.has(node) || budget.n <= 0) return;
    seen.add(node);
    budget.n -= 1;
    if (Array.isArray(node)) {
      node.slice(0, 12).forEach(function (v, i) {
        collectImageUrls(v, path + '[' + i + ']', out, depth + 1, seen, budget);
      });
      return;
    }
    Object.keys(node).forEach(function (k) {
      const v = node[k];
      const p = path + '.' + k;
      if (typeof v === 'string') {
        if (isImageUrl(v)) {
          out.push({ url: v, path: p, score: scoreCandidate(v, p) });
        } else if (v.length > 2 && v.length < MAX_TEXT_LEN && (v.trim()[0] === '{' || v.trim()[0] === '[')) {
          try { collectImageUrls(JSON.parse(v), p + '~JSON~', out, depth + 1, seen, budget); } catch (e) {}
        }
      } else if (v && typeof v === 'object') {
        collectImageUrls(v, p, out, depth + 1, seen, budget);
      }
    });
  }

  function registerEntry(candidates, path) {
    if (!candidates || !candidates.length) return false;
    const unique = [];
    const seenUrl = new Set();
    candidates.forEach(function (c) {
      const k = urlKey(c.url);
      if (seenUrl.has(k)) return;
      seenUrl.add(k);
      unique.push(c);
    });
    unique.sort(function (a, b) { return b.score - a.score; });
    const best = unique[0];
    const downloadable = hasDownloadGradeHint(best.url, best.path) && !hasWatermarkHint(best.url, best.path);
    const keys = new Set();
    unique.forEach(function (c) {
      const id = extractId(c.url);
      if (id) keys.add(id);
      keys.add(urlKey(c.url));
    });
    if (!keys.size) return false;

    const entry = {
      downloadUrl: downloadable ? best.url : '',
      bestUrl: best.url,
      bestPath: best.path,
      previewUrls: unique.map(function (c) { return c.url; }),
      score: best.score,
      downloadable: downloadable,
      path: path,
    };
    // 父条目（如 image_infos[i]）与内部 cover_url_map 可能重复注册：只保留可下载且画质更高的条目
    let updated = 0;
    keys.forEach(function (k) {
      const old = imageEntries.get(k);
      const better = !old ||
        (downloadable && !old.downloadable) ||
        (downloadable === old.downloadable && best.score > old.score);
      if (!better) return;
      imageEntries.set(k, entry);
      updated += 1;
    });
    if (!updated) return false;
    debugStats.entries = imageEntries.size;
    debugStats.downloadable = Array.from(imageEntries.values()).filter(function (e) { return e.downloadable; }).length;
    log('条目:', path, '| 画质候选:', unique.length, '| 可下载原图:', downloadable, '| 最佳:', best.path);
    return true;
  }

  // 在响应中按「图片条目数组」或「分辨率 map 的父对象」划分条目，避免把整页图片混成一条
  function scanEntries(node, path, depth, seen, budget) {
    if (!node || typeof node !== 'object' || depth > 12 || seen.has(node) || budget.n <= 0) return;
    seen.add(node);
    budget.n -= 1;
    if (Array.isArray(node)) {
      if (ITEM_ARRAY_KEY.test(path.split('.').pop() || '')) {
        node.slice(0, 30).forEach(function (item, i) {
          const out = [];
          safe(function () { collectImageUrls(item, path + '[' + i + ']', out, 0, new Set(), { n: 3000 }); });
          if (out.length) registerEntry(out, path + '[' + i + ']');
        });
      }
      node.slice(0, 30).forEach(function (v, i) {
        scanEntries(v, path + '[' + i + ']', depth + 1, seen, budget);
      });
      return;
    }
    Object.keys(node).forEach(function (k) {
      const v = node[k];
      const p = path + '.' + k;
      if (MAP_KEY.test(k) && v && typeof v === 'object') {
        // 分辨率 map 的父对象通常就是单张图片条目
        const out = [];
        safe(function () { collectImageUrls(node, p, out, 0, new Set(), { n: 3000 }); });
        if (out.length) registerEntry(out, path);
      } else if (typeof v === 'string') {
        const t = v.trim();
        if (t.length > 2 && t.length < MAX_TEXT_LEN && (t[0] === '{' || t[0] === '[')) {
          try { scanEntries(JSON.parse(t), p + '~JSON~', depth + 1, seen, budget); } catch (e) {}
        }
      } else if (v && typeof v === 'object') {
        scanEntries(v, p, depth + 1, seen, budget);
      }
    });
  }

  function collectFieldSamples(node, path, depth, seen, budget) {
    if (fieldSamples.length >= 80 && keyFieldSamples.length >= 80) return;
    if (!node || typeof node !== 'object' || depth > 10 || seen.has(node) || budget.n <= 0) return;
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
      if (typeof v === 'string' && isImageUrl(v)) {
        recordFieldLine(p + ' = ' + v.slice(0, 220));
      } else if (typeof v === 'string' && v.length > 2 && v.length < MAX_TEXT_LEN && (v.trim()[0] === '{' || v.trim()[0] === '[')) {
        try { collectFieldSamples(JSON.parse(v), p + '~JSON~', depth + 1, seen, budget); } catch (e) {}
      } else if (v && typeof v === 'object') {
        collectFieldSamples(v, p, depth + 1, seen, budget);
      }
    });
  }

  // 资源列表接口（如 /octo_api/v1/resource/list）返回 { resource_id, image: { uri } }，
  // 画布节点数据（window.__canvas_data__）只带 resourceId 不带签名 URL，这里建立 resourceId -> uri 映射。
  function collectResourceRefs(node, depth, seen, budget) {
    if (!node || typeof node !== 'object' || depth > 12 || seen.has(node) || budget.n <= 0) return;
    seen.add(node);
    budget.n -= 1;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && i < 80; i++) {
        collectResourceRefs(node[i], depth + 1, seen, budget);
      }
      return;
    }
    const rid = typeof node.resource_id === 'string' ? node.resource_id
      : (typeof node.resourceId === 'string' ? node.resourceId : '');
    if (rid) {
      const media = node.image;
      if (media && typeof media === 'object' && typeof media.uri === 'string' && media.uri.length > 4) {
        resourceUriMap.set(rid, media.uri);
      }
    }
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const v = node[keys[i]];
      if (v && typeof v === 'object') {
        collectResourceRefs(v, depth + 1, seen, budget);
      } else if (typeof v === 'string' && v.length > 2 && v.length < MAX_TEXT_LEN && (v.trim()[0] === '{' || v.trim()[0] === '[')) {
        try { collectResourceRefs(JSON.parse(v), depth + 1, seen, budget); } catch (e) {}
      }
    }
  }

  function ingestPayload(obj, url) {
    if (!obj || typeof obj !== 'object') return;
    safe(function () { collectResourceRefs(obj, 0, new Set(), { n: 8000 }); });
    safe(function () { collectFieldSamples(obj, '$', 0, new Set(), { n: 6000 }); });
    safe(function () { scanEntries(obj, '$', 0, new Set(), { n: 20000 }); });
    renderHud();
    scheduleScan();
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
      safe(function () { ingestPayload(JSON.parse(candidate), url); });
    }
    renderHud();
    scheduleScan();
  }

  // ===== 页面初始数据探测 =====
  let initDiagDone = false;
  function scanInitialData() {
    const globals = ['__INITIAL_STATE__', '__NEXT_DATA__', '_ROUTER_DATA', 'INITIAL_STATE', '__NUXT__', 'pageData'];
    const found = globals.filter(function (k) { return !!window[k]; });
    if (!initDiagDone) {
      initDiagDone = true;
      routerDiagnostics.push('初始数据全局变量: ' + (found.join(', ') || '未发现'));
      let html = '';
      try { html = document.documentElement.outerHTML || ''; } catch (e) {}
      routerDiagnostics.push('HTML 含 image_infos: ' + html.includes('image_infos') +
        ' | 含 cover_url_map: ' + html.includes('cover_url_map') +
        ' | 含 original: ' + html.includes('original') +
        ' | 长度: ' + html.length);
      routerDiagnostics.push(PERMISSION_NOTE);
      renderSamples();
    }
    found.forEach(function (k) {
      safe(function () { scanEntries(window[k], '$' + k, 0, new Set(), { n: 30000 }); });
    });
    // 内嵌 <script type="application/json"> 常见于 SSR 页面
    safe(function () {
      document.querySelectorAll('script[type="application/json"]').forEach(function (s, i) {
        const t = (s.textContent || '').trim();
        if (!t || t.length > MAX_TEXT_LEN || (t[0] !== '{' && t[0] !== '[')) return;
        safe(function () { ingestPayload(JSON.parse(t), 'inline-json-' + i); });
      });
    });
  }

  // ===== 网络 hook：只观察，绝不替换页面拿到的 Response =====
  function observeSseStream(body, url) {
    let reader;
    try { reader = body.getReader(); } catch (e) { return; }
    const decoder = new TextDecoder();
    let buffer = '';
    function pump() {
      reader.read().then(function (result) {
        if (result.done) return;
        const chunk = decoder.decode(result.value, { stream: true });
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
      if (!response.clone) return;
      const ct = (response.headers && response.headers.get && response.headers.get('content-type')) || '';
      const copy = response.clone();
      if (ct.includes('text/event-stream') && copy.body && copy.body.getReader) {
        recordUrl(url, 'SSE', ct);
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

  if (!window.fetch.__jimengCleanHooked) {
    const wrappedFetch = function (...args) {
      const req = args[0];
      const url = typeof req === 'string' ? req : (req && req.url) || '';
      return nativeFetch.apply(this, args).then(function (response) {
        return handleResponse(url, response);
      });
    };
    wrappedFetch.__jimengCleanHooked = true;
    window.fetch = wrappedFetch;
  }

  if (!XMLHttpRequest.prototype.open.__jimengCleanHooked) {
    const wrappedOpen = function (method, url, ...rest) {
      this.__jimengCleanUrl = typeof url === 'string' ? url : String(url);
      return nativeOpen.call(this, method, url, ...rest);
    };
    wrappedOpen.__jimengCleanHooked = true;
    XMLHttpRequest.prototype.open = wrappedOpen;

    const wrappedSend = function (...args) {
      const xhr = this;
      safe(function () {
        xhr.addEventListener('load', function () {
          safe(function () {
            const url = xhr.__jimengCleanUrl || '';
            if (!shouldInspectUrl(url)) return;
            debugStats.apiHits += 1;
            if (xhr.responseType === 'json' && xhr.response && typeof xhr.response === 'object') {
              recordUrl(url, 'XHR-JSON');
              ingestPayload(xhr.response, url);
            } else if (!xhr.responseType || xhr.responseType === 'text') {
              recordUrl(url, 'XHR');
              if (!xhr.responseText) return;
              ingestText(xhr.responseText, url);
            } else if (xhr.response && typeof xhr.response === 'object') {
              recordUrl(url, 'XHR-OBJ');
              ingestPayload(xhr.response, url);
            }
          });
        });
      });
      return nativeSend.apply(this, args);
    };
    wrappedSend.__jimengCleanHooked = true;
    XMLHttpRequest.prototype.send = wrappedSend;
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

  async function sniffExt(blob) {
    if (!blob || !blob.slice) return '';
    try {
      const buf = await blob.slice(0, 12).arrayBuffer();
      const b = new Uint8Array(buf);
      if (b[0] === 0xff && b[1] === 0xd8) return '.jpg';
      if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return '.png';
      if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return '.webp';
    } catch (e) {}
    return '';
  }

  // 将 JPEG/WebP 无损封装为 PNG：画布解码后再编码 PNG，像素不二次有损压缩
  async function toPngBlob(blob) {
    if (!blob) return blob;
    const sniffed = await sniffExt(blob);
    if (sniffed === '.png') return blob;
    if (typeof createImageBitmap !== 'function') throw new Error('浏览器不支持 createImageBitmap');
    const bmp = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法获取 2D 画布上下文');
      ctx.drawImage(bmp, 0, 0);
      const png = await new Promise(function (resolve, reject) {
        canvas.toBlob(function (b) {
          if (b) resolve(b); else reject(new Error('canvas.toBlob 返回空'));
        }, 'image/png');
      });
      return png;
    } finally {
      if (bmp.close) bmp.close();
    }
  }

  async function downloadFilename(url, blob, forcePng) {
    const id = extractId(url);
    const ext = (url || '').match(/\.(png|jpe?g|webp|gif)(?:\?|$)/i);
    let suffix = ext ? ext[1].toLowerCase() : '';
    // :0:0.image 实际内容是 JPEG/PNG，按文件头修正扩展名，避免存成 .image/.png
    const sniffed = await sniffExt(blob);
    if (sniffed) suffix = sniffed.slice(1);
    if (forcePng) suffix = 'png';
    if (!suffix) suffix = 'png';
    return 'jimeng_' + (id || Date.now()) + '.' + suffix;
  }

  async function downloadFile(url, asPng) {
    if (!url) return false;
    let isCrossOrigin = false;
    try { isCrossOrigin = new URL(url, location.origin).origin !== location.origin; } catch (e) {}
    // 签名图 CDN 多为 ACAO:* 且无 Allow-Credentials，带 Cookie 会触发 CORS 失败
    const options = {
      credentials: isCrossOrigin ? 'omit' : 'include',
      referrerPolicy: 'strict-origin-when-cross-origin',
    };
    if (isCrossOrigin) options.mode = 'cors';
    try {
      const res = await nativeFetch(url, options);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      let blob = await res.blob();
      let converted = false;
      if (asPng) {
        try {
          blob = await toPngBlob(blob);
          converted = true;
        } catch (e) {
          console.warn(PREFIX, 'PNG 转存失败，保留原始格式:', e);
        }
      }
      const filename = await downloadFilename(url, blob, converted);
      saveBlob(blob, filename);
      log('已下载:', filename, url);
      return true;
    } catch (e) {
      const fallbackName = await downloadFilename(url, null, !!asPng);
      if (typeof GM_download === 'function') {
        try {
          GM_download({ url: url, name: fallbackName, saveAs: true });
          log('已通过 GM_download 下载:', fallbackName);
          return true;
        } catch (e2) { console.warn(PREFIX, 'GM_download 失败:', e2); }
      }
      const a = document.createElement('a');
      a.href = url;
      a.download = fallbackName;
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
    if (document.getElementById('jimeng-dl-styles')) return;
    const style = document.createElement('style');
    style.id = 'jimeng-dl-styles';
    style.textContent = [
      '.jimeng-dl-btn {',
      'position:absolute; bottom:10px; right:10px; z-index:2147483647;',
      'display:inline-flex; align-items:center; gap:5px; padding:6px 12px;',
      'background:rgba(0,0,0,0.66); color:#fff; border:none; border-radius:8px;',
      'font-size:12px; font-weight:500; cursor:pointer; backdrop-filter:blur(6px);',
      'line-height:1; white-space:nowrap; pointer-events:all; user-select:none;',
      '}',
      '.jimeng-dl-btn:hover:not(:disabled) { background:rgba(0,0,0,0.86); }',
      '.jimeng-dl-btn:disabled { cursor:not-allowed; opacity:0.75; }',
      '.jimeng-dl-btn.jimeng-dl-success { background:rgba(16,185,129,0.85); }',
      '.jimeng-dl-btn.jimeng-dl-error { background:rgba(239,68,68,0.82); }',
      '.jimeng-dl-btn svg { flex-shrink:0; }',
      // 即梦画布 GPU 混合渲染时节点 DOM 会被 visibility:hidden / 卸载；按钮改挂 body 上的固定浮层
      '.jimeng-dl-btn.jimeng-dl-float {',
      'position:fixed; left:0; top:0; right:auto; bottom:auto; z-index:2147483647;',
      'display:inline-flex; visibility:visible !important; pointer-events:auto !important;',
      'box-shadow:0 2px 8px rgba(0,0,0,0.35);',
      '}',
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function buildDownloadButton(label, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'jimeng-dl-btn';
    btn.innerHTML = DOWNLOAD_ICON + ' ' + label;
    btn.addEventListener('click', async function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      btn.disabled = true;
      btn.innerHTML = '下载中...';
      try {
        const ok = await onClick(btn);
        btn.classList.add(ok ? 'jimeng-dl-success' : 'jimeng-dl-error');
        btn.innerHTML = ok ? '✓ 已下载' : '失败，点击重试';
      } catch (e) {
        btn.classList.add('jimeng-dl-error');
        btn.innerHTML = '失败，点击重试';
        console.error(PREFIX, e);
      }
      setTimeout(function () {
        btn.disabled = false;
        btn.classList.remove('jimeng-dl-success', 'jimeng-dl-error');
        btn.innerHTML = DOWNLOAD_ICON + ' ' + label;
      }, 2500);
    });
    return btn;
  }

  function makeButton(container, label, onClick) {
    if (!container || !container.children) return null;
    // 以容器里「当前是否真的还挂着按钮」为准（不再用 dataset 一次性锁死）：
    // 页面重绘把按钮删掉后，下一次扫描会重新挂上
    for (let i = 0; i < container.children.length; i++) {
      if (container.children[i].classList && container.children[i].classList.contains('jimeng-dl-btn')) {
        return container.children[i];
      }
    }
    try {
      if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    } catch (e) {}
    const btn = buildDownloadButton(label, onClick);
    container.appendChild(btn);
    debugStats.buttons += 1;
    renderHud();
    return btn;
  }

  function findEntryForImg(img) {
    const src = img.src || img.getAttribute('data-src') || '';
    if (!src) return null;
    const id = extractId(src);
    if (id && imageEntries.has(id)) return imageEntries.get(id);
    const k = urlKey(src);
    if (k && imageEntries.has(k)) return imageEntries.get(k);
    return null;
  }

  function tryInjectForImg(img) {
    if (!isCanvasPage()) return;
    // 不再用 img.dataset 一次性锁死：按钮被页面重绘移除后必须能补挂
    if (!img.src || img.src.startsWith('data:')) return;
    debugStats.imgScanned += 1;
    if (img.src && (IMAGE_URL_HINT.test(img.src) || (img.naturalWidth || 0) >= 300)) {
      if (imgSamples.length < 12) {
        const line = img.src.slice(0, 600);
        if (!imgSamples.includes(line)) {
          imgSamples.push(line);
          renderSamples();
        }
      }
    }
    const entry = findEntryForImg(img);
    if (!entry || !entry.downloadable) return;
    // 图片尚未完成布局（宽高为 0）时先不挂，避免误挂到上层大容器
    const imgRect = img.getBoundingClientRect();
    if (!imgRect.width || !imgRect.height) return;
    if (img.dataset) img.dataset.jimengInjected = '1';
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
    makeButton(host, '下载 PNG', function () {
      return downloadFile(entry.downloadUrl, true);
    });
  }

  // ===== 画布节点浮层按钮 =====
  // 即梦画布采用 GPU 混合渲染：图片实际画在 canvas 上，DOM 节点在未悬停时被隐藏或卸载。
  // 因此按钮挂在 body 的独立 fixed 浮层，位置每帧跟随节点元素坐标。
  function ensureOverlayRoot() {
    if (!document.body) return null;
    if (overlayRoot && overlayRoot.isConnected) return overlayRoot;
    overlayRoot = document.getElementById('jimeng-dl-overlay');
    if (!overlayRoot) {
      overlayRoot = document.createElement('div');
      overlayRoot.id = 'jimeng-dl-overlay';
      overlayRoot.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
      document.body.appendChild(overlayRoot);
    }
    return overlayRoot;
  }

  function getCanvasSnapshotNodeMap() {
    try {
      const doc = window.__canvas_data__ && window.__canvas_data__.document;
      const snap = doc && doc._snapshot;
      const nodes = snap && snap.nodes;
      if (!nodes || typeof nodes.length !== 'number') return null;
      const map = new Map();
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n && n.id) map.set(n.id, n);
      }
      return map;
    } catch (e) {
      return null;
    }
  }

  function collectImageNodeElements() {
    const map = new Map();
    const els = document.querySelectorAll('.react-flow__node-image[data-id]');
    els.forEach(function (el) {
      const id = el.getAttribute('data-id');
      if (!id) return;
      let vis = 'visible';
      try { vis = getComputedStyle(el).visibility; } catch (e) {}
      const old = map.get(id);
      // 同一节点可能同时有「可见空占位」和「隐藏原生」两份，优先取可见那份的几何信息
      if (!old || (old.visibility === 'hidden' && vis !== 'hidden')) {
        map.set(id, { el: el, visibility: vis });
      }
    });
    return map;
  }

  function collectImgEntryHints() {
    const hints = new Map();
    document.querySelectorAll('.react-flow__node-image[data-id] img').forEach(function (img) {
      const nodeEl = img.closest ? img.closest('.react-flow__node-image[data-id]') : null;
      const id = nodeEl && nodeEl.getAttribute('data-id');
      if (!id) return;
      const entry = findEntryForImg(img);
      if (entry && entry.downloadable) hints.set(id, entry);
    });
    return hints;
  }

  function resourceIdsOfNode(node) {
    const ids = [];
    const data = node && node.data;
    if (!data) return ids;
    function add(v) {
      if (typeof v === 'string' && v && ids.indexOf(v) < 0) ids.push(v);
    }
    add(data.resourceId);
    add(data.resource_id);
    if (Array.isArray(data.resourceIds)) data.resourceIds.forEach(add);
    if (Array.isArray(data.resource_ids)) data.resource_ids.forEach(add);
    if (Array.isArray(data.resourceBatches)) {
      data.resourceBatches.forEach(function (b) {
        if (b && Array.isArray(b.resourceIds)) b.resourceIds.forEach(add);
      });
    }
    // 不同前端版本字段名/嵌套层级可能不同：在 data 内通用搜索 resourceId/resource_id/resourceIds
    const seen = new Set();
    (function walk(o, depth) {
      if (!o || typeof o !== 'object' || depth > 4 || seen.has(o) || ids.length > 30) return;
      seen.add(o);
      if (Array.isArray(o)) {
        for (let i = 0; i < o.length && i < 20; i++) walk(o[i], depth + 1);
        return;
      }
      Object.keys(o).forEach(function (k) {
        const v = o[k];
        if (/^(resource_?id|resource_?ids)$/i.test(k)) {
          if (typeof v === 'string') add(v);
          else if (Array.isArray(v)) v.forEach(add);
        } else if (v && typeof v === 'object') {
          walk(v, depth + 1);
        }
      });
    })(data, 0);
    return ids;
  }

  function overlayEntryForNode(node, nodeId, imgHints) {
    const rids = resourceIdsOfNode(node);
    for (let i = 0; i < rids.length; i++) {
      const uri = resourceUriMap.get(rids[i]);
      if (!uri) continue;
      const id = extractId(uri);
      if (id && imageEntries.has(id)) return imageEntries.get(id);
    }
    if (imgHints && imgHints.has(nodeId)) return imgHints.get(nodeId);
    return null;
  }

  // 某些环境下资源列表请求可能早于脚本 hook 生效（或来自缓存），主动补一次 resource/list，
  // 避免 resourceUriMap 为空导致画布节点映射不到原图。
  let resourceFetchTries = 0;
  let resourceFetchTimer = null;

  function projectIdFromLocation() {
    try {
      const segs = (location.pathname || '').split('/').filter(Boolean);
      const idx = segs.indexOf('ai-canvas');
      if (idx >= 0 && segs[idx + 1]) return segs[idx + 1];
      const qs = new URLSearchParams(location.search || '');
      return qs.get('projectId') || qs.get('project_id') || qs.get('workspaceId') || '';
    } catch (e) {
      return '';
    }
  }

  function maybeSelfFetchResourceList() {
    if (!isCanvasPage()) return;
    if (resourceUriMap.size > 0 || resourceFetchTries >= 3 || resourceFetchTimer) return;
    const pid = projectIdFromLocation();
    if (!pid) return;
    resourceFetchTimer = setTimeout(function () {
      resourceFetchTimer = null;
      resourceFetchTries += 1;
      if (resourceUriMap.size > 0) return;
      try {
        nativeFetch('/octo_api/v1/resource/list', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ project_id: pid }),
        }).then(function (r) {
          return r && r.ok ? r.text() : '';
        }).then(function (text) {
          if (!text) return;
          ingestText(text, '/octo_api/v1/resource/list (self)');
          scheduleScan();
        }).catch(function () {});
      } catch (e) {}
    }, 1200);
  }

  let lastDiagWarn = 0;
  let canvasSeenAt = 0;

  function diagSnapshot() {
    const nodeMap = getCanvasSnapshotNodeMap();
    const elems = collectImageNodeElements();
    return {
      href: location.href,
      isCanvasPage: isCanvasPage(),
      hasCanvasData: !!window.__canvas_data__,
      canvasNodeCount: nodeMap ? nodeMap.size : 0,
      imageNodeEls: elems.size,
      resourceUriCount: resourceUriMap.size,
      entryMapSize: imageEntries.size,
      overlayButtons: overlayStateByNode.size,
      stats: Object.assign({}, debugStats),
    };
  }

  function maybeWarnDiagnostics() {
    if (!isCanvasPage()) { canvasSeenAt = 0; return; }
    if (!canvasSeenAt) canvasSeenAt = Date.now();
    if (overlayStateByNode.size > 0) return;
    if (Date.now() - canvasSeenAt < 6000) return;
    const now = Date.now();
    if (now - lastDiagWarn < 15000) return;
    const d = diagSnapshot();
    // 页面还没出现画布节点时先不提示
    if (!d.hasCanvasData && !d.imageNodeEls) return;
    lastDiagWarn = now;
    console.warn(PREFIX, '画布未生成下载按钮，诊断快照：', d);
  }

  function positionOverlay(st) {
    const anchor = st.anchor;
    if (!anchor || !anchor.isConnected) {
      st.btn.style.display = 'none';
      return;
    }
    let rect;
    try { rect = anchor.getBoundingClientRect(); } catch (e) {
      st.btn.style.display = 'none';
      return;
    }
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!rect || rect.width < 40 || rect.height < 40 ||
        rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) {
      st.btn.style.display = 'none';
      return;
    }
    st.btn.style.display = 'inline-flex';
    const bw = st.btn.offsetWidth || 96;
    const bh = st.btn.offsetHeight || 25;
    const pad = 10;
    let left = rect.right - bw - pad;
    let top = rect.bottom - bh - pad;
    left = Math.min(Math.max(left, 8), Math.max(8, vw - bw - 8));
    top = Math.min(Math.max(top, 8), Math.max(8, vh - bh - 8));
    st.btn.style.left = Math.round(left) + 'px';
    st.btn.style.top = Math.round(top) + 'px';
  }

  function ensureOverlayRaf() {
    if (overlayRaf) return;
    const tick = function () {
      overlayRaf = null;
      if (!overlayStateByNode.size) return;
      if (!isCanvasPage()) return;
      const elems = collectImageNodeElements();
      overlayStateByNode.forEach(function (st, id) {
        const info = elems.get(id);
        if (info) st.anchor = info.el;
        positionOverlay(st);
      });
      overlayRaf = requestAnimationFrame(tick);
    };
    overlayRaf = requestAnimationFrame(tick);
  }

  function clearCanvasOverlays() {
    overlayStateByNode.forEach(function (st) {
      try { st.btn.remove(); } catch (e) {}
    });
    overlayStateByNode.clear();
    if (overlayRoot) overlayRoot.style.display = 'none';
    if (overlayRaf) {
      cancelAnimationFrame(overlayRaf);
      overlayRaf = null;
    }
  }

  function scanCanvasOverlays() {
    const root = ensureOverlayRoot();
    if (!root) return;
    root.style.display = 'block';
    const nodeMap = getCanvasSnapshotNodeMap();
    const nodeEls = collectImageNodeElements();
    const imgHints = collectImgEntryHints();
    const active = new Set();
    nodeEls.forEach(function (info, id) {
      const node = nodeMap ? nodeMap.get(id) : null;
      const entry = overlayEntryForNode(node, id, imgHints);
      if (!entry || !entry.downloadable) return;
      let st = overlayStateByNode.get(id);
      if (!st) {
        const state = { id: id, btn: null, entry: entry, anchor: info.el };
        state.btn = buildDownloadButton('下载 PNG', function () {
          return downloadFile(state.entry.downloadUrl, true);
        });
        state.btn.classList.add('jimeng-dl-float');
        state.btn.dataset.jimengNodeId = id;
        root.appendChild(state.btn);
        overlayStateByNode.set(id, state);
        st = state;
      } else {
        st.entry = entry;
        st.anchor = info.el;
        if (!st.btn.isConnected) root.appendChild(st.btn);
      }
      positionOverlay(st);
      active.add(id);
    });
    overlayStateByNode.forEach(function (st, id) {
      if (!active.has(id)) {
        try { st.btn.remove(); } catch (e) {}
        overlayStateByNode.delete(id);
      }
    });
    if (overlayStateByNode.size) ensureOverlayRaf();
  }

  function cleanupNonCanvas() {
    if (isCanvasPage()) {
      if (hud) hud.style.display = 'block';
      if (samples && samples.dataset.jimengOpen === '1') samples.style.display = 'block';
      if (overlayRoot) overlayRoot.style.display = 'block';
      return;
    }
    safe(function () {
      document.querySelectorAll('.jimeng-dl-btn').forEach(function (b) { b.remove(); });
    });
    safe(clearCanvasOverlays);
    if (hud) hud.style.display = 'none';
    if (samples) samples.style.display = 'none';
  }

  function scan() {
    cleanupNonCanvas();
    if (!isCanvasPage()) return;
    safe(maybeSelfFetchResourceList);
    safe(scanCanvasOverlays);
    // 旧 DOM 内嵌按钮仅在拿不到画布节点数据时作为兜底；
    // 混合渲染下节点 DOM 会被隐藏/卸载，不能依赖它常驻。
    if (!getCanvasSnapshotNodeMap()) {
      safe(function () {
        document.querySelectorAll('img').forEach(tryInjectForImg);
      });
    }
    renderHud();
    safe(maybeWarnDiagnostics);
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
    const text = 'JimengCleanDL | api:' + debugStats.apiHits +
      ' | 条目:' + debugStats.entries +
      ' | 原图:' + debugStats.downloadable +
      ' | 按钮:' + document.querySelectorAll('.jimeng-dl-btn').length +
      ' | 字段:' + (keyFieldSamples.length + fieldSamples.length);
    if (text === lastHudText) return;
    lastHudText = text;
    hud.textContent = text;
  }

  function renderSamples() {
    if (!samples || samples.style.display === 'none') return;
    const parts = [PERMISSION_NOTE, ''];
    if (keyUrlSamples.length) {
      parts.push('--- 导出/下载相关请求 ---');
      parts.push.apply(parts, keyUrlSamples.slice());
    }
    parts.push.apply(parts, urlSamples.slice());
    if (routerDiagnostics.length) {
      parts.push('--- 页面诊断 ---');
      parts.push.apply(parts, routerDiagnostics);
    }
    if (keyFieldSamples.length) {
      parts.push('--- 导出/水印/原图字段样本 ---');
      parts.push.apply(parts, keyFieldSamples.slice());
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
    if (hud || !document.body || document.getElementById('jimeng-clean-hud')) return;
    hud = document.createElement('div');
    hud.id = 'jimeng-clean-hud';
    hud.style.cssText = [
      'position:fixed', 'bottom:12px', 'left:12px', 'z-index:2147483647',
      'padding:6px 10px', 'border-radius:6px', 'background:rgba(20,20,20,0.78)',
      'color:#fff', 'font:12px/1.4 monospace', 'cursor:pointer', 'pointer-events:auto',
    ].join(';');
    hud.title = '点击展开/收起请求样本与权限说明';
    hud.addEventListener('click', function () {
      if (!samples) return;
      const open = samples.style.display === 'none';
      samples.style.display = open ? 'block' : 'none';
      samples.dataset.jimengOpen = open ? '1' : '0';
      renderSamples();
    });
    document.body.appendChild(hud);

    samples = document.createElement('textarea');
    samples.id = 'jimeng-clean-samples';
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
    if (node.id === 'jimeng-clean-hud' || node.id === 'jimeng-clean-samples' || node.id === 'jimeng-dl-styles') return true;
    if (node.className && typeof node.className === 'string' && node.className.includes('jimeng-dl-btn')) return true;
    return false;
  }

  function init() {
    safe(injectStyles);
    safe(initHud);
    safe(scanInitialData);
    safe(scan);
    const root = document.body || document.documentElement;
    if (!root || typeof MutationObserver !== 'function') return;
    let busy = false;
    let observer = null;
    observer = new MutationObserver(function (records) {
      if (busy) return;
      if (records.length && records.every(function (r) { return isOurNode(r.target); })) {
        observer.takeRecords();
        return;
      }
      busy = true;
      try {
        observer.takeRecords();
        safe(injectStyles);
        safe(initHud);
        safe(scanInitialData);
        safe(scan);
      } finally {
        observer.takeRecords();
        busy = false;
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    setInterval(function () { safe(scan); }, 2000);
  }

  window.__jimengDlDebug = function () {
    const diag = diagSnapshot();
    return {
      diag: diag,
      stats: Object.assign({}, debugStats),
      overlayButtons: overlayStateByNode.size,
      resourceUriCount: resourceUriMap.size,
      entryMapSize: imageEntries.size,
      sampleEntries: (function () {
        const seen = new Set();
        return Array.from(imageEntries.values()).filter(function (e) {
          if (!e.downloadable || seen.has(e.downloadUrl)) return false;
          seen.add(e.downloadUrl);
          return true;
        }).slice(0, 5);
      })(),
      urlSamples: urlSamples.slice(),
      keyUrlSamples: keyUrlSamples.slice(),
      fieldSamples: fieldSamples.slice(),
      keyFieldSamples: keyFieldSamples.slice(),
      imgSamples: imgSamples.slice(),
      routerDiagnostics: routerDiagnostics.slice(),
      ingestText: ingestText,
      ingestPayload: ingestPayload,
      shouldInspectUrl: shouldInspectUrl,
      scoreCandidate: scoreCandidate,
      isCanvasPage: isCanvasPage,
      toPngBlob: toPngBlob,
    };
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { safe(init); });
  } else {
    safe(init);
  }
  log('脚本已启动 v0.4.3（Edge版），仅画布页生效，浮层按钮跟随画布节点并无损转存 PNG');
})();

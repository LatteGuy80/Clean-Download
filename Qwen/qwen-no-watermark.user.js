// ==UserScript==
// @name         千问无水印原图下载
// @namespace    https://github.com/LatteGuy80/Clean-Download
// @version      0.5.0
// @description  从千问网页端接口响应中提取 _invisibleWatermark 无水印原图地址，为 AI 生成图片挂载下载按钮
// @author       Clean-Download
// @match        https://www.qianwen.com/*
// @match        https://chat.qwen.ai/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const PREFIX = '[QwenCleanDL]';
  const CDN_HOST_HINTS = [
    'workspace-zb-cdn.qianwen.com',
    'workspace-zb-cdn.quark.cn',
    'wanx.alicdn.com',
    'qianwen.com',
    'quark.cn',
    'alicdn.com',
    'aliyuncs.com',
    'cdn.qwenlm.ai',
  ];
  const PAYLOAD_MARKERS = [
    '_invisibleWatermark', 'imageList', 'wanx_text_to_image',
    'display_list', 'watermark_image', 'ai_watermark_image', 'image_ori_raw',
  ];
  const IMAGE_URL_RE = /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i;

  // 展示图 URL（origin+pathname） -> 接口下发的无水印原图 URL
  const urlToCleanUrl = new Map();
  const apiOriginalKeys = new Set();
  const debugStats = { apiHits: 0, displays: 0, cleanImages: 0, watermarkFields: 0, imgScanned: 0 };
  const samples = [];

  const nativeFetch = window.fetch.bind(window);
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;

  function log(...args) {
    console.log(PREFIX, ...args);
  }

  function normalizeProtocol(url) {
    if (typeof url !== 'string' || !url) return url;
    if (window.location.protocol === 'https:' && url.startsWith('http://')) {
      return 'https://' + url.slice(7);
    }
    return url;
  }

  function normalizeUrlKey(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const parsed = new URL(url, window.location.origin);
      return parsed.origin + parsed.pathname;
    } catch (e) {
      return url.split('?')[0];
    }
  }

  function pickUrl(value) {
    if (typeof value === 'string') return value || '';
    if (value && typeof value === 'object') {
      return value.url || value.image_url || value.src || value.original_url || value.download_url || '';
    }
    return '';
  }

  function shouldIngestRequest(url) {
    if (!url || typeof url !== 'string') return false;
    return url.includes('qianwen.com') || url.includes('qwen.ai') || url.includes('quark.cn');
  }

  function isLikelyGeneratedUrl(url) {
    if (!url || url.startsWith('data:')) return false;
    try {
      const host = new URL(url, window.location.origin).hostname.toLowerCase();
      return CDN_HOST_HINTS.some(function (hint) {
        return host === hint || host.endsWith('.' + hint);
      });
    } catch (e) {
      return false;
    }
  }

  function registerUrlPair(displayUrl, cleanUrl) {
    const clean = normalizeProtocol(cleanUrl);
    if (!clean) return false;
    const key = normalizeUrlKey(clean);
    apiOriginalKeys.add(key);
    urlToCleanUrl.set(key, clean);
    if (displayUrl) urlToCleanUrl.set(normalizeUrlKey(displayUrl), clean);
    return true;
  }

  // 千问万相生图：imageList[].imageUrl = _invisibleWatermark.png（无可见水印原图）
  // url / resizeUrl = _visibleWatermark.png（带可见水印的展示图）
  function collectFromWanxItem(item) {
    if (!item || typeof item !== 'object') return 0;
    const cleanUrl = pickUrl(item.imageUrl);
    if (!cleanUrl) return 0;
    debugStats.displays += 1;
    debugStats.cleanImages += 1;

    let added = registerUrlPair(cleanUrl, cleanUrl) ? 1 : 0;
    ['url', 'resizeUrl', 'watermark_image', 'ai_watermark_image'].forEach(function (key) {
      const displayUrl = pickUrl(item[key]);
      if (displayUrl) {
        debugStats.watermarkFields += 1;
        if (registerUrlPair(displayUrl, cleanUrl)) added += 1;
      }
    });
    return added;
  }

  // 兼容 display_list 结构（旧版/分享页）
  function collectFromDisplay(item) {
    if (!item || typeof item !== 'object' || item.type === 'ref_image') return 0;
    const candidates = [item, item.display, item.content].filter(Boolean);
    let cleanUrl = '';
    let watermarkKeys = Object.create(null);
    let total = 0;

    candidates.forEach(function (obj) {
      if (!cleanUrl) {
        cleanUrl = pickUrl(obj.image) || pickUrl(obj.original_image) || pickUrl(obj.origin_image) ||
          pickUrl(obj.original_url) || pickUrl(obj.image_ori_raw) || pickUrl(obj.clean_image);
      }
      ['watermark_image', 'ai_watermark_image', 'brand_watermark_image', 'watermark_url'].forEach(function (key) {
        const u = pickUrl(obj[key]);
        if (u) watermarkKeys[normalizeUrlKey(u)] = u;
      });
    });
    if (!cleanUrl) return 0;

    debugStats.displays += 1;
    debugStats.cleanImages += 1;
    const cleanKey = normalizeUrlKey(cleanUrl);
    urlToCleanUrl.set(cleanKey, normalizeProtocol(cleanUrl));
    apiOriginalKeys.add(cleanKey);
    total += 1;

    Object.keys(watermarkKeys).forEach(function (k) {
      if (k === cleanKey) return;
      debugStats.watermarkFields += 1;
      if (registerUrlPair(watermarkKeys[k], cleanUrl)) total += 1;
    });
    return total;
  }

  function tryParseJsonString(str) {
    if (typeof str !== 'string') return null;
    const t = str.trim();
    if (t.length < 2 || (t[0] !== '{' && t[0] !== '[')) return null;
    try {
      const obj = JSON.parse(t);
      return obj && typeof obj === 'object' ? obj : null;
    } catch (e) {
      return null;
    }
  }

  // 递归遍历对象/数组，并拆开字符串里内嵌的 JSON（千问 content / pluginCall）
  function ingestPayload(payload) {
    if (!payload || typeof payload !== 'object') return 0;
    const seen = new Set();
    let total = 0;

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || seen.has(node) || depth > 16) return;
      seen.add(node);

      if (Array.isArray(node.imageList)) {
        node.imageList.forEach(function (item) { total += collectFromWanxItem(item); });
      }
      if (Array.isArray(node.display_list)) {
        node.display_list.forEach(function (display) { total += collectFromDisplay(display); });
      }
      Object.keys(node).forEach(function (k) {
        const v = node[k];
        if (typeof v === 'string') {
          const nested = tryParseJsonString(v);
          if (nested) walk(nested, depth + 1);
        } else if (v && typeof v === 'object') {
          walk(v, depth + 1);
        }
      });
    }

    walk(payload, 0);
    if (total > 0) {
      log('捕获到无水印原图映射，本次新增:', total, '累计键:', urlToCleanUrl.size);
    }
    renderHud();
    return total;
  }

  // 采样：聚焦对话/生图响应，拆开内嵌 JSON，输出图片 URL 字段路径
  function collectUrlHints(text, apiUrl) {
    if (typeof text !== 'string' || text.length > 800000 || text.length < 20) return;
    const shortApi = (apiUrl || '').replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    if (!/msg\/list|chat|snap|share|image|gen|assistant/i.test(shortApi)) return;
    let parsed;
    try {
      parsed = JSON.parse(text.trim());
    } catch (e) {
      return;
    }
    const hints = [];
    const seen = new Set();
    function walkPath(node, path, depth) {
      if (hints.length >= 30 || depth > 14 || !node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.slice(0, 8).forEach(function (v, i) { walkPath(v, path + '[' + i + ']', depth + 1); });
      } else {
        Object.keys(node).forEach(function (k) {
          const v = node[k];
          const p = path + '.' + k;
          if (typeof v === 'string') {
            if (v.length > 25 && v.includes('http') && IMAGE_URL_RE.test(v) && !seen.has(v)) {
              seen.add(v);
              hints.push(p + ' = ' + v.slice(0, 240));
            }
            const nested = tryParseJsonString(v);
            if (nested) walkPath(nested, p + '~JSON~', depth + 1);
          } else if (v && typeof v === 'object') {
            walkPath(v, p, depth + 1);
          }
        });
      }
    }
    walkPath(parsed, '$', 0);
    if (!hints.length) return;
    const entry = 'API ' + shortApi + ' | len=' + text.length + '\n' + hints.join('\n');
    const idx = samples.findIndex(function (s) { return s.startsWith('API ' + shortApi + ' |'); });
    if (idx >= 0) samples.splice(idx, 1);
    samples.unshift(entry);
    if (samples.length > 3) samples.length = 3;
    renderSamples();
  }

  function parseResponseText(text, apiUrl) {
    if (typeof text !== 'string') return 0;
    collectUrlHints(text, apiUrl);
    if (!PAYLOAD_MARKERS.some(function (m) { return text.includes(m); })) return 0;
    const trimmed = text.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return 0;
    try {
      return ingestPayload(JSON.parse(trimmed));
    } catch (e) {
      return 0;
    }
  }

  function observeSnapStream(response, apiUrl) {
    if (!response || !response.body || !response.body.getReader) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let lastEvent = '';

    function pump() {
      reader.read().then(function (result) {
        if (result.done) return;
        buffer += decoder.decode(result.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        lines.forEach(function (line) {
          const trimmed = line.trimEnd();
          if (trimmed.startsWith('event:')) {
            lastEvent = trimmed.slice(6).trim();
            return;
          }
          if (trimmed.startsWith('data:')) {
            const data = trimmed.slice(5).trim();
            collectUrlHints(data, apiUrl);
            if (lastEvent === 'complete' || PAYLOAD_MARKERS.some(function (m) { return data.includes(m); })) {
              parseResponseText(data, apiUrl);
            }
          }
          if (trimmed === '') lastEvent = '';
        });
        pump();
      }).catch(function () {});
    }
    pump();
  }

  function handleNetworkResponse(url, response) {
    if (!shouldIngestRequest(url)) return;
    debugStats.apiHits += 1;
    renderHud();
    const contentType = (response.headers && response.headers.get && response.headers.get('content-type')) || '';
    if (contentType.includes('text/event-stream') || url.includes('/api/v1/chat/snap')) {
      observeSnapStream(response.clone(), url);
      return;
    }
    response.clone().text().then(function (text) { parseResponseText(text, url); }).catch(function () {});
  }

  window.fetch = function (...args) {
    const requestUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
    return nativeFetch.apply(this, args).then(function (response) {
      handleNetworkResponse(requestUrl, response);
      return response;
    });
  };

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__qwenCleanUrl = typeof url === 'string' ? url : String(url);
    return nativeOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      const url = this.__qwenCleanUrl || '';
      if (shouldIngestRequest(url)) {
        debugStats.apiHits += 1;
        renderHud();
        parseResponseText(this.responseText, url);
      }
    });
    return nativeSend.apply(this, args);
  };

  function resolveDownloadUrl(fallbackUrl) {
    const key = normalizeUrlKey(fallbackUrl);
    if (urlToCleanUrl.has(key)) return normalizeProtocol(urlToCleanUrl.get(key));
    // 文件名变体兜底：visibleWatermark -> invisibleWatermark
    try {
      const u = new URL(fallbackUrl, window.location.origin);
      if (u.pathname.includes('_visibleWatermark')) {
        const alt = u.origin + u.pathname.replace('_visibleWatermark', '_invisibleWatermark');
        if (apiOriginalKeys.has(normalizeUrlKey(alt))) return normalizeProtocol(alt);
      }
    } catch (e) {}
    const normalized = normalizeProtocol(fallbackUrl);
    if (apiOriginalKeys.has(normalizeUrlKey(normalized))) return normalized;
    return normalized;
  }

  function blobFromImage(img) {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext('2d').drawImage(img, 0, 0);
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        blob ? resolve(blob) : reject(new Error('canvas toBlob failed'));
      }, 'image/png');
    });
  }

  function requestBlobViaXHR(url) {
    return new Promise(function (resolve, reject) {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      xhr.responseType = 'blob';
      xhr.withCredentials = true;
      xhr.onload = function () {
        if (this.status >= 200 && this.status < 300) resolve(this.response);
        else reject(new Error('HTTP ' + this.status));
      };
      xhr.onerror = function () { reject(new Error('network error')); };
      xhr.send();
    });
  }

  async function downloadImage(url) {
    const clean = normalizeProtocol(url);
    if (!clean) return;
    const attempts = [
      async function () {
        const res = await nativeFetch(clean, {
          credentials: 'include',
          mode: 'cors',
          referrerPolicy: 'strict-origin-when-cross-origin',
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.blob();
      },
      function () { return requestBlobViaXHR(clean); },
      function () {
        return new Promise(function (resolve, reject) {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = function () { blobFromImage(img).then(resolve, reject); };
          img.onerror = function () { reject(new Error('cross-origin image failed')); };
          img.src = clean;
        });
      },
    ];
    let lastError;
    for (const attempt of attempts) {
      try {
        const blob = await attempt();
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = 'qwen_clean_' + Date.now() + '.png';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 1000);
        log('已下载无水印原图:', clean);
        return;
      } catch (e) {
        lastError = e;
      }
    }
    console.error(PREFIX, '下载失败:', lastError, clean);
  }

  function getBackgroundImageUrl(el) {
    const bg = window.getComputedStyle(el).backgroundImage;
    if (!bg || bg === 'none') return '';
    const match = bg.match(/url\(["']?(.+?)["']?\)/);
    return match ? match[1] : '';
  }

  function isLargeEnough(el) {
    const rect = el.getBoundingClientRect();
    return rect.width >= 96 && rect.height >= 96;
  }

  function attachButton(el, getUrl) {
    if (el.querySelector && el.querySelector('.qwen-clean-dl-btn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '下载原图';
    btn.title = '下载无可见水印原图';
    btn.className = 'qwen-clean-dl-btn';
    btn.style.cssText = [
      'position:absolute', 'top:6px', 'right:6px', 'z-index:2147483647',
      'padding:4px 8px', 'border:0', 'border-radius:6px',
      'background:rgba(15,110,255,0.92)', 'color:#fff', 'font-size:11px',
      'font-weight:600', 'line-height:1.4', 'cursor:pointer', 'pointer-events:auto',
    ].join(';');
    btn.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      downloadImage(getUrl());
    });
    el.appendChild(btn);
    renderHud();
  }

  function processImage(img) {
    if (!img || !img.src || img.src.startsWith('data:')) return;
    debugStats.imgScanned += 1;
    const hasMarker = img.hasAttribute('data-image-watermark-url') || img.hasAttribute('data-image-context');
    if (!hasMarker && (!isLargeEnough(img) || !isLikelyGeneratedUrl(img.src))) return;
    let host = img.parentElement;
    if (!host || host === document.body) {
      host = img;
      host.style.position = 'relative';
    } else if (window.getComputedStyle(host).position === 'static') {
      host.style.position = 'relative';
    }
    // 弹窗/顶层浮层内一律不挂按钮（不依赖弹窗文案、类名或内容）
    if (isInPopupOverlay(img) || isInPopupOverlay(host)) return;
    attachButton(host, function () { return resolveDownloadUrl(img.currentSrc || img.src); });
  }

  function processBackground(el) {
    if (!el || !el.hasAttribute('data-image-context')) return;
    const bgUrl = getBackgroundImageUrl(el);
    if (!bgUrl || !isLikelyGeneratedUrl(bgUrl) || !isLargeEnough(el)) return;
    if (isInPopupOverlay(el)) return;
    attachButton(el, function () { return resolveDownloadUrl(bgUrl); });
  }

  // ===== 通用弹窗/顶层浮层识别 =====
  // 不依赖弹窗文案、CSS 类名或内部图片内容，只依据结构特征：
  //   1) 脱离普通文档流（fixed/absolute）且建立高于会话内容的层级（z-index >= 1）
  //   2) 尺寸足以覆盖内容区域（排除 tooltip / 小菜单 / 按钮浮层）
  //   3) 命中测试证明它确实压在会话内容之上（与底层内容重叠处 elementFromPoint 命中该浮层子树）
  function getStyle(el) {
    try { return window.getComputedStyle(el); } catch (e) { return null; }
  }

  function isPositionedLayer(cs) {
    return !!cs && (cs.position === 'fixed' || cs.position === 'absolute') &&
      (parseInt(cs.zIndex, 10) || 0) >= 1;
  }

  let cachedAnchors = null;
  function getSessionAnchors() {
    if (cachedAnchors) return cachedAnchors;
    const out = [];
    const imgs = document.querySelectorAll('img');
    for (let i = 0; i < imgs.length && out.length < 8; i++) {
      const img = imgs[i];
      const r = img.getBoundingClientRect();
      if (r.width < 100 || r.height < 100) continue;
      let node = img.parentElement, inLayer = false;
      for (let d = 0; d < 10 && node && node !== document.body; d++) {
        const cs = getStyle(node);
        if (isPositionedLayer(cs) && cs.pointerEvents !== 'none' &&
            cs.visibility !== 'hidden' && cs.opacity !== '0') {
          inLayer = true;
          break;
        }
        node = node.parentElement;
      }
      if (!inLayer) out.push(img);
    }
    cachedAnchors = out;
    return out;
  }

  function coversSessionContent(layer, rect) {
    if (typeof document.elementFromPoint !== 'function') return false;
    const anchors = getSessionAnchors();
    for (let i = 0; i < anchors.length; i++) {
      const ar = anchors[i].getBoundingClientRect();
      const x1 = Math.max(rect.left, ar.left);
      const y1 = Math.max(rect.top, ar.top);
      const x2 = Math.min(rect.right, ar.right);
      const y2 = Math.min(rect.bottom, ar.bottom);
      if (x2 - x1 < 40 || y2 - y1 < 30) continue;
      const pts = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.75]];
      for (let j = 0; j < pts.length; j++) {
        const x = x1 + (x2 - x1) * pts[j][0];
        const y = y1 + (y2 - y1) * pts[j][1];
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === layer || layer.contains(hit))) return true;
      }
    }
    return false;
  }

  function isInPopupOverlay(el) {
    let node = el;
    for (let d = 0; d < 16 && node && node !== document.body; d++) {
      const cs = getStyle(node);
      if (isPositionedLayer(cs) && cs.pointerEvents !== 'none' &&
          cs.visibility !== 'hidden' && cs.opacity !== '0') {
        const r = node.getBoundingClientRect();
        if (r.width >= 160 && r.height >= 100 && coversSessionContent(node, r)) return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function removeButtonsInPopups() {
    const btns = document.querySelectorAll('.qwen-clean-dl-btn');
    for (let i = 0; i < btns.length; i++) {
      const btn = btns[i];
      if (btn.parentElement && isInPopupOverlay(btn.parentElement)) {
        btn.remove();
      }
    }
  }

  function scan() {
    cachedAnchors = null;
    removeButtonsInPopups();
    document.querySelectorAll('img').forEach(processImage);
    document.querySelectorAll('[data-image-context]').forEach(processBackground);
    renderHud();
  }

  // 可见诊断条：点击可切换样本面板
  let hud = null;
  let sampleBox = null;
  let samplesVisible = false;
  function renderHud() {
    if (!hud) return;
    const buttons = document.querySelectorAll('.qwen-clean-dl-btn').length;
    hud.textContent = 'QwenCleanDL | api:' + debugStats.apiHits +
      ' | 原图:' + debugStats.cleanImages +
      ' | 映射:' + urlToCleanUrl.size +
      ' | 按钮:' + buttons +
      ' | 图:' + debugStats.imgScanned;
  }

  function renderSamples() {
    if (!sampleBox) return;
    sampleBox.value = samples.join('\n---\n');
  }

  function initHud() {
    if (!document.body || document.getElementById('qwen-clean-hud')) return;
    hud = document.createElement('div');
    hud.id = 'qwen-clean-hud';
    hud.style.cssText = [
      'position:fixed', 'bottom:12px', 'left:12px', 'z-index:2147483647',
      'padding:6px 10px', 'border-radius:6px', 'background:rgba(20,20,20,0.78)',
      'color:#fff', 'font:12px/1.4 monospace', 'cursor:pointer', 'pointer-events:auto',
    ].join(';');
    hud.addEventListener('click', function () {
      samplesVisible = !samplesVisible;
      sampleBox.style.display = samplesVisible ? 'block' : 'none';
    });
    document.body.appendChild(hud);

    sampleBox = document.createElement('textarea');
    sampleBox.id = 'qwen-clean-samples';
    sampleBox.setAttribute('role', 'textbox');
    sampleBox.readOnly = true;
    sampleBox.style.cssText = [
      'position:fixed', 'bottom:46px', 'left:12px', 'width:560px', 'height:220px',
      'z-index:2147483646', 'padding:6px', 'border:1px solid #555', 'border-radius:6px',
      'background:rgba(20,20,20,0.88)', 'color:#9f9', 'font:10px/1.3 monospace',
      'resize:none', 'display:none',
    ].join(';');
    document.body.appendChild(sampleBox);
    renderHud();
    renderSamples();
  }

  let scanTimer = null;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(function () {
      scanTimer = null;
      scan();
    }, 200);
  }

  function init() {
    initHud();
    scan();
    const observer = new MutationObserver(function () {
      initHud();
      scheduleScan();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  window.__qwenDlDebug = function () {
    return {
      stats: Object.assign({}, debugStats),
      mappingSize: urlToCleanUrl.size,
      sampleMappings: Array.from(urlToCleanUrl.entries()).slice(0, 5),
      samples: samples.slice(),
      resolve: resolveDownloadUrl,
      ingestPayload: ingestPayload,
    };
  };
  window.__qwenDlCore = {
    ingestPayload: ingestPayload,
    parseResponseText: parseResponseText,
    resolveDownloadUrl: resolveDownloadUrl,
    normalizeUrlKey: normalizeUrlKey,
    shouldIngestRequest: shouldIngestRequest,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
  log('脚本已启动 v0.5.0，等待接口响应');
})();

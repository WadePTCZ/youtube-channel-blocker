// sniffer.js（運行於 MAIN World）
// 職責：從 YouTube 的資料來源（ytInitialData、youtubei API 回應、SPA 導覽事件）
// 建立「videoId → 頻道 ID / Handle / 頻道名稱 / 觀看次數文字」對照表，再廣播給 content.js。
//
// v1.1 修正重點：
//   右側推薦欄已改用新版 lockupViewModel，卡片裡常常「沒有」頻道 browseId 與 @handle，
//   只剩頻道名稱文字。舊版只在找到 browseId/handle 時才記錄，導致推薦欄卡片完全無法辨識頻道。
//   現在會結構化解析 lockupViewModel，把頻道名稱與觀看次數一併記下。
(function () {
  'use strict';

  const MAX_ENTRIES = 5000;
  const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const CHANNEL_ID_RE = /^UC[a-zA-Z0-9_-]{22}$/;
  const VIEW_HINT_RE = /次觀看|次观看|觀看次數|观看次数|正在觀看|正在观看|\bviews?\b|\bwatching\b/i;
  const FIELDS = ['channelId', 'channelHandle', 'channelName', 'viewText'];

  const channelMap = new Map();

  // ---------- 小工具 ----------
  function textOf(t) {
    if (!t) return null;
    if (typeof t === 'string') return t;
    if (typeof t.simpleText === 'string') return t.simpleText;
    if (typeof t.content === 'string') return t.content;
    if (Array.isArray(t.runs)) return t.runs.map(r => (r && r.text) || '').join('') || null;
    return null;
  }

  function channelFromEndpoint(ep) {
    const be = ep && ep.browseEndpoint;
    if (!be) return { channelId: null, channelHandle: null };
    return {
      channelId: typeof be.browseId === 'string' && CHANNEL_ID_RE.test(be.browseId) ? be.browseId : null,
      channelHandle: typeof be.canonicalBaseUrl === 'string' && be.canonicalBaseUrl.startsWith('/@')
        ? be.canonicalBaseUrl.slice(1) : null
    };
  }

  function channelFromJson(obj) {
    if (!obj) return { channelId: null, channelHandle: null };
    let s = '';
    try { s = JSON.stringify(obj) || ''; } catch (e) { return { channelId: null, channelHandle: null }; }
    const c = s.match(/"browseId":"(UC[a-zA-Z0-9_-]{22})"/);
    const h = s.match(/"canonicalBaseUrl":"\/(@[^"\/?#]+)/);
    return { channelId: c ? c[1] : null, channelHandle: h ? h[1] : null };
  }

  const hasChannel = ch => Boolean(ch.channelId || ch.channelHandle);

  // ---------- 各種卡片格式的解析 ----------
  // 舊版：videoRenderer（搜尋/訂閱）、compactVideoRenderer（舊推薦欄）、gridVideoRenderer
  function fromClassic(r) {
    if (!r || !VIDEO_ID_RE.test(r.videoId || '')) return null;
    const byline = r.longBylineText || r.shortBylineText || r.ownerText || null;
    const run = byline && Array.isArray(byline.runs) ? byline.runs[0] : null;

    let ch = channelFromEndpoint(run && run.navigationEndpoint);
    if (!hasChannel(ch)) ch = channelFromJson(byline);
    if (!hasChannel(ch)) ch = channelFromJson(r);

    return {
      videoId: r.videoId,
      channelId: ch.channelId,
      channelHandle: ch.channelHandle,
      channelName: (run && run.text) || textOf(byline) || null,
      viewText: textOf(r.viewCountText) || textOf(r.shortViewCountText) || null
    };
  }

  // 新版：lockupViewModel（首頁、右側推薦欄）
  function fromLockup(r) {
    if (!r || !VIDEO_ID_RE.test(r.contentId || '')) return null;
    if (typeof r.contentType === 'string' && /PLAYLIST|CHANNEL/i.test(r.contentType)) return null;

    const meta = r.metadata && r.metadata.lockupMetadataViewModel;
    const cmv = meta && meta.metadata && meta.metadata.contentMetadataViewModel;
    const rows = (cmv && cmv.metadataRows) || [];
    const rowTexts = rows.map(row =>
      ((row && row.metadataParts) || []).map(p => textOf(p && p.text)).filter(Boolean)
    );

    // 第一列第一段 = 頻道名稱（推薦欄通常只有這個能用）
    let channelName = (rowTexts[0] && rowTexts[0][0]) || null;
    if (channelName && VIEW_HINT_RE.test(channelName)) channelName = null;

    let viewText = null;
    outer:
    for (const parts of rowTexts) {
      for (const p of parts) {
        if (VIEW_HINT_RE.test(p)) { viewText = p; break outer; }
      }
    }

    // 頭像（首頁才有）或文字連結中的頻道 browseEndpoint
    let ch = channelFromJson(meta && meta.image);
    if (!hasChannel(ch)) ch = channelFromJson(meta);
    if (!hasChannel(ch)) ch = channelFromJson(r);

    return {
      videoId: r.contentId,
      channelId: ch.channelId,
      channelHandle: ch.channelHandle,
      channelName,
      viewText
    };
  }

  // 觀看頁本身的上傳者（給 popup「一鍵封鎖」使用）
  function extractWatchOwner(root) {
    try {
      const vid = root && root.currentVideoEndpoint && root.currentVideoEndpoint.watchEndpoint &&
        root.currentVideoEndpoint.watchEndpoint.videoId;
      if (!vid || !VIDEO_ID_RE.test(vid)) return null;
      const contents = root.contents && root.contents.twoColumnWatchNextResults &&
        root.contents.twoColumnWatchNextResults.results &&
        root.contents.twoColumnWatchNextResults.results.results &&
        root.contents.twoColumnWatchNextResults.results.results.contents;
      if (!Array.isArray(contents)) return null;
      for (const c of contents) {
        const owner = c && c.videoSecondaryInfoRenderer && c.videoSecondaryInfoRenderer.owner &&
          c.videoSecondaryInfoRenderer.owner.videoOwnerRenderer;
        if (!owner) continue;
        let ch = channelFromEndpoint(owner.navigationEndpoint);
        if (!hasChannel(ch)) ch = channelFromJson(owner);
        const run = owner.title && Array.isArray(owner.title.runs) ? owner.title.runs[0] : null;
        return {
          videoId: vid,
          channelId: ch.channelId,
          channelHandle: ch.channelHandle,
          channelName: (run && run.text) || textOf(owner.title) || null,
          viewText: null
        };
      }
    } catch (e) {}
    return null;
  }

  const CARD_PARSERS = {
    videoRenderer: fromClassic,
    compactVideoRenderer: fromClassic,
    gridVideoRenderer: fromClassic,
    lockupViewModel: fromLockup
  };
  const CARD_KEYS = Object.keys(CARD_PARSERS);

  // 走訪整棵資料樹（含循環參照保護與節點上限）
  function extractMappings(root) {
    const list = [];
    if (!root || typeof root !== 'object') return list;

    const stack = [root];
    const seen = new WeakSet();
    let budget = 400000;

    try {
      while (stack.length > 0 && budget-- > 0) {
        const node = stack.pop();
        if (!node || typeof node !== 'object' || seen.has(node)) continue;
        seen.add(node);
        if (typeof Node === 'function' && node instanceof Node) continue;

        if (Array.isArray(node)) {
          for (let i = node.length - 1; i >= 0; i--) {
            const v = node[i];
            if (v && typeof v === 'object') stack.push(v);
          }
          continue;
        }

        let isCard = false;
        for (const key of CARD_KEYS) {
          const r = node[key];
          if (r && typeof r === 'object') {
            isCard = true;
            try {
              const m = CARD_PARSERS[key](r);
              if (m) list.push(m);
            } catch (e) {}
          }
        }
        if (isCard) continue;

        const keys = Object.keys(node);
        for (let i = 0; i < keys.length; i++) {
          let v;
          try { v = node[keys[i]]; } catch (e) { continue; }
          if (v && typeof v === 'object') stack.push(v);
        }
      }
    } catch (err) {}

    return list;
  }

  // ---------- 儲存與廣播 ----------
  function store(m) {
    if (!m || !m.videoId) return false;
    if (!m.channelId && !m.channelHandle && !m.channelName && !m.viewText) return false;

    const old = channelMap.get(m.videoId);
    if (!old) {
      channelMap.set(m.videoId, {
        videoId: m.videoId,
        channelId: m.channelId || null,
        channelHandle: m.channelHandle || null,
        channelName: m.channelName || null,
        viewText: m.viewText || null
      });
      if (channelMap.size > MAX_ENTRIES) channelMap.delete(channelMap.keys().next().value);
      return true;
    }

    let changed = false;
    for (const k of FIELDS) {
      if (!m[k]) continue;
      // 頻道資訊只補空缺；觀看次數允許更新成較新的文字
      if (!old[k] || (k === 'viewText' && old[k] !== m[k])) {
        old[k] = m[k];
        changed = true;
      }
    }
    return changed;
  }

  function broadcast(mappings, source) {
    if (!mappings.length) return;
    // 以 JSON 字串傳遞，確保跨 MAIN / ISOLATED world 一定讀得到
    window.dispatchEvent(new CustomEvent('YT_MAPPING_BROADCAST', {
      detail: JSON.stringify({ mappings, source })
    }));
  }

  function ingest(root, source) {
    try {
      if (!root || typeof root !== 'object') return;
      const mappings = extractMappings(root);
      const owner = extractWatchOwner(root) ||
        extractWatchOwner(root.response) ||
        extractWatchOwner(root.response && root.response.response);
      if (owner) mappings.push(owner);

      const changed = [];
      for (const m of mappings) {
        if (store(m)) changed.push(channelMap.get(m.videoId));
      }
      broadcast(changed, source);
    } catch (e) {}
  }

  // content.js 晚啟動時，主動索取已累積的對照表
  window.addEventListener('YT_REQUEST_CACHE', () => {
    broadcast(Array.from(channelMap.values()), 'CACHE_HANDSHAKE');
  });

  // 1) 首次載入：ytInitialData
  let pollAttempts = 0;
  const pollTimer = setInterval(() => {
    pollAttempts++;
    if (window.ytInitialData) {
      clearInterval(pollTimer);
      ingest(window.ytInitialData, 'ytInitialData');
    } else if (pollAttempts >= 100) {
      clearInterval(pollTimer);
    }
  }, 100);

  // 2) SPA 導覽完成時，YouTube 會把整頁資料放在事件 detail 裡（含讀快取、上一頁的情況）
  ['yt-navigate-finish', 'yt-page-data-updated'].forEach(type => {
    window.addEventListener(type, (e) => {
      const d = e && e.detail;
      if (d && typeof d === 'object') setTimeout(() => ingest(d, 'NAV:' + type), 0);
    });
  });

  // 3) 攔截 youtubei API（捲動載入、推薦欄續載、搜尋）
  function getRequestUrl(arg) {
    if (!arg) return '';
    if (typeof arg === 'string') return arg;
    if (arg.url) return arg.url;
    if (arg.href) return arg.href;
    try { return String(arg); } catch (e) { return ''; }
  }

  const rawFetch = window.fetch;
  if (typeof rawFetch === 'function') {
    window.fetch = function (...args) {
      const promise = rawFetch.apply(this, args);
      try {
        const url = getRequestUrl(args[0]);
        const m = url.match(/\/youtubei\/v1\/(browse|next|search)\b/);
        if (m) {
          promise.then(res => {
            try {
              res.clone().json().then(data => ingest(data, 'FETCH:/' + m[1])).catch(() => {});
            } catch (e) {}
          }).catch(() => {});
        }
      } catch (e) {}
      return promise;
    };
  }
})();

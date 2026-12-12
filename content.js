// content.js（運行於 ISOLATED World）
//
// v1.1 修正重點：
//   1. 右側推薦欄（新版 yt-lockup-view-model）沒有頻道連結，也沒有 byline / channel-name class，
//      舊版抓不到任何頻道身分 → 卡片停在 WAIT 狀態永遠不會被隱藏。
//      現在改從 metadata 第一列讀頻道名稱，並搭配 sniffer 的 lockupViewModel 對照表。
//   2. 觀看次數門檻只在「首頁」與「影片頁右側推薦欄」生效；
//      喜歡的影片、觀看紀錄、搜尋、訂閱、頻道頁等一律不套用。
//   3. 修正舊版 ytd-channel-name 文字會連 tooltip 一起抓、變成「名稱名稱」而比對失敗的問題。
//   4. 每次重新檢查都完整評估（不再因為曾經 KEEP 就跳過），避免 YouTube 重複利用卡片元素時漏判。
(function () {
  'use strict';

  const CARD_SELECTOR =
    'ytd-rich-item-renderer, ytd-compact-video-renderer, ytd-video-renderer, ytd-grid-video-renderer, yt-lockup-view-model';
  const CARD_ROOT_SELECTOR =
    'ytd-rich-item-renderer, ytd-compact-video-renderer, ytd-video-renderer, ytd-grid-video-renderer';
  const PLAYER_SELECTOR =
    'ytd-video-preview, #preview, #inline-preview-player, ytd-player, #movie_player, .html5-video-player';
  const UC_RE = /^UC[a-zA-Z0-9_-]{22}$/;

  // ==========================================
  // 工具函式
  // ==========================================
  function safeDecode(s) {
    try { return decodeURIComponent(s); } catch (e) { return s; }
  }

  function normName(s) {
    return String(s || '')
      .normalize('NFKC')
      .replace(/[​-‍﻿]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function normHandle(s) {
    return safeDecode(String(s || '').trim())
      .replace(/^\/?@/, '')
      .replace(/[\/?#].*$/, '')
      .normalize('NFKC')
      .toLowerCase();
  }

  function firstLine(s) {
    return String(s || '').split(/\n/).map(x => x.trim()).find(Boolean) || '';
  }

  function uniq(arr) {
    return Array.from(new Set(arr.filter(Boolean)));
  }

  // 觀看次數門檻的適用範圍：只有首頁、影片頁右側推薦欄
  function getViewFilterScope(card) {
    const path = window.location.pathname;

    if (path === '/') {
      const browse = card.closest('ytd-browse');
      if (!browse) return null;
      const subtype = browse.getAttribute('page-subtype');
      return (subtype === 'home' || subtype === null) ? 'HOME' : null;
    }

    if (path === '/watch') {
      if (card.closest('ytd-watch-next-secondary-results-renderer, ytd-watch-flexy #related')) {
        return 'WATCH_SIDEBAR';
      }
    }

    return null;
  }

  // ==========================================
  // Module 1: Block Engine（ID + Handle + 頻道名稱）
  // ==========================================
  const BlockEngine = {
    ids: new Set(),
    handles: new Set(),
    names: new Set(),

    updateList(list) {
      this.ids.clear();
      this.handles.clear();
      this.names.clear();

      (Array.isArray(list) ? list : []).forEach(raw => {
        if (typeof raw !== 'string') return;
        // 舊版一鍵封鎖可能存到含換行的名稱（tooltip 重複），逐行拆開處理
        raw.split(/[\r\n]+/).forEach(line => {
          const item = line.trim();
          if (!item) return;
          if (UC_RE.test(item)) {
            this.ids.add(item);
          } else if (item.startsWith('@')) {
            const h = normHandle(item);
            if (h) this.handles.add(h);
          } else {
            const n = normName(item);
            if (n) this.names.add(n);
          }
        });
      });
    },

    isBlocked(identity) {
      for (const id of identity.channelIds) {
        if (this.ids.has(id)) return true;
      }
      for (const h of identity.handles) {
        if (this.handles.has(normHandle(h))) return true;
      }
      for (const n of identity.names) {
        if (this.names.has(normName(n))) return true;
      }
      return false;
    }
  };

  // ==========================================
  // Module 2: ViewFilter Engine
  // ==========================================
  const VIEW_PATTERNS = [
    /(\d[\d,.]*)\s*([萬万億亿kmb])?\s*(?:次觀看|次观看|views?\b)/i,
    /(?:觀看次數|观看次数)[：:]\s*(\d[\d,.]*)\s*([萬万億亿])?\s*次/,
    /(\d[\d,.]*)\s*([萬万億亿kmb])?\s*(?:人正在觀看|人正在观看|人正在看|watching)/i
  ];
  // 只有數字、後面緊接「N 天前」的格式（只用在 metadata 區塊，避免誤抓標題數字）
  const BARE_NUMBER_PATTERNS = [
    /(?:^|[^\d:])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([萬万億亿kmb])?\s*(?:[·•\s])+\s*(?:直播時間[：:\s]*)?\d+\s*(?:秒|分鐘|分|小時|天|週|周|個月|月|年)前/i,
    /(?:^|[^\d:])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([kmb])?\s*(?:[·•\s])+\s*\d+\s*(?:sec|min|hour|day|week|month|year)s?\s*ago/i
  ];

  const viewCache = new WeakMap(); // card → { vid, views }

  const ViewFilterEngine = {
    minViews: 0,

    updateMinViews(val) {
      this.minViews = parseInt(val, 10) || 0;
    },

    toNumber(numStr, unitStr) {
      const num = parseFloat(String(numStr).replace(/,/g, ''));
      if (isNaN(num)) return null;
      const u = (unitStr || '').toLowerCase();
      if (u === '億' || u === '亿') return num * 1e8;
      if (u === '萬' || u === '万') return num * 1e4;
      if (u === 'b') return num * 1e9;
      if (u === 'm') return num * 1e6;
      if (u === 'k') return num * 1e3;
      return num;
    },

    parseViewText(text, allowBareNumber) {
      if (!text) return null;
      const t = String(text).replace(/ /g, ' ');
      if (/無觀看次數|没有观看|沒有觀看|No views/i.test(t)) return 0;
      for (const re of VIEW_PATTERNS) {
        const m = t.match(re);
        if (m) return this.toNumber(m[1], m[2]);
      }
      if (allowBareNumber) {
        for (const re of BARE_NUMBER_PATTERNS) {
          const m = t.match(re);
          if (m) return this.toNumber(m[1], m[2]);
        }
      }
      return null;
    },

    viewsFromDom(card) {
      // 1. 新版 lockup 的 metadata 列、舊版 #metadata-line
      const metaEls = card.querySelectorAll(
        '[class*="metadata-row"] [class*="metadata-text"], [class*="metadata-row"], #metadata-line span, #metadata-line'
      );
      for (const el of metaEls) {
        if (el.closest(PLAYER_SELECTOR)) continue;
        const v = this.parseViewText(el.textContent, false);
        if (v !== null) return v;
      }

      // 2. aria-label（舊版卡片的標題連結）
      const labeled = card.querySelectorAll('[aria-label]');
      for (const el of labeled) {
        if (el.closest(PLAYER_SELECTOR)) continue;
        const v = this.parseViewText(el.getAttribute('aria-label'), false);
        if (v !== null) return v;
      }

      // 3. 純數字 + 「N 天前」的格式，只在 metadata 區塊內找
      const block = card.querySelector(
        'yt-content-metadata-view-model, [class*="content-metadata-view-model"], ytd-video-meta-block, #metadata'
      );
      if (block) {
        const v = this.parseViewText(block.textContent, true);
        if (v !== null) return v;
      }
      return null;
    },

    getViews(card, identity) {
      const vid = identity.videoId;
      if (vid) {
        const cached = viewCache.get(card);
        if (cached && cached.vid === vid) return cached.views;
      }

      let views = null;
      if (identity.mapping && identity.mapping.viewText) {
        views = this.parseViewText(identity.mapping.viewText, true);
      }
      if (views === null) views = this.viewsFromDom(card);

      if (views !== null && vid) viewCache.set(card, { vid, views });
      return views;
    },

    isBelowThreshold(card, identity) {
      if (this.minViews <= 0) return false;
      if (!getViewFilterScope(card)) return false;
      const views = this.getViews(card, identity);
      return views !== null && views < this.minViews;
    }
  };

  // ==========================================
  // Module 3: Identity Engine
  // ==========================================
  function emptyIdentity(cardType, videoId) {
    return { cardType, videoId: videoId || null, mapping: null, channelIds: [], handles: [], names: [], known: false };
  }

  const IdentityEngine = {
    apiMap: new Map(),

    addMappings(mappings) {
      let changed = 0;
      mappings.forEach(m => {
        if (!m || !m.videoId) return;
        const old = this.apiMap.get(m.videoId);
        if (!old) {
          this.apiMap.set(m.videoId, Object.assign({}, m));
          if (this.apiMap.size > 5000) this.apiMap.delete(this.apiMap.keys().next().value);
          changed++;
          return;
        }
        let touched = false;
        ['channelId', 'channelHandle', 'channelName', 'viewText'].forEach(k => {
          if (m[k] && old[k] !== m[k] && (!old[k] || k === 'viewText')) {
            old[k] = m[k];
            touched = true;
          }
        });
        if (touched) changed++;
      });
      return changed;
    },

    // 從 DOM 讀出頻道身分（作為 sniffer 對照表的補充）
    fromDom(card) {
      const ids = [];
      const handles = [];
      const names = [];

      const channelA = card.querySelector('a[href*="/channel/UC"]');
      if (channelA) {
        const m = (channelA.getAttribute('href') || '').match(/\/channel\/(UC[a-zA-Z0-9_-]{22})/);
        if (m) ids.push(m[1]);
      }

      const handleA = card.querySelector('a[href*="/@"]');
      if (handleA) {
        const m = (handleA.getAttribute('href') || '').match(/\/(@[^\/?#]+)/);
        if (m) handles.push(safeDecode(m[1]));
      }

      const pushName = (s) => {
        const line = firstLine(s);
        if (!line) return;
        names.push(line);
        const head = line.split(/\s*[•·]\s*/)[0];
        if (head && head !== line) names.push(head);
      };

      // 舊版卡片：只取 #text，避免連 tooltip 一起抓成「名稱名稱」
      card.querySelectorAll('ytd-channel-name').forEach(el => {
        const text = el.querySelector('#text');
        pushName(text ? text.textContent : el.textContent);
      });

      // 新版 lockup（首頁、推薦欄）：metadata 第一列就是頻道名稱
      const firstRow = card.querySelector('[class*="metadata-row"]');
      if (firstRow) {
        const firstText = firstRow.querySelector('[class*="metadata-text"], .yt-core-attributed-string');
        pushName(firstText ? firstText.textContent : firstRow.textContent);
        pushName(firstRow.textContent);
      }

      return { ids, handles, names };
    },

    resolve(card) {
      // Shorts
      const shortsA = card.querySelector('a[href*="/shorts/"]');
      if (shortsA || card.hasAttribute('is-shorts') ||
          card.closest('ytd-reel-shelf-renderer, ytd-rich-shelf-renderer[is-shorts]')) {
        const vid = (shortsA && (shortsA.getAttribute('href') || '').match(/\/shorts\/([a-zA-Z0-9_-]{11})/)) || null;
        return emptyIdentity('SHORTS', vid && vid[1]);
      }

      // 系統合輯（Mix）
      const titleEl = card.querySelector('#video-title, h3, [class*="title"]');
      const titleText = titleEl ? titleEl.textContent.trim() : '';
      const mixA = card.querySelector('a[href*="list=RD"]');
      if (mixA || /^(合輯|Mix)\s*[-–]/.test(titleText)) {
        return emptyIdentity('MIX');
      }

      // 一般影片
      let vid = null;
      const watchA = card.querySelector('a[href*="watch?v="]');
      if (watchA) {
        const m = (watchA.getAttribute('href') || '').match(/[?&]v=([a-zA-Z0-9_-]{11})/);
        if (m) vid = m[1];
      }

      const mapping = vid ? (this.apiMap.get(vid) || null) : null;
      const dom = this.fromDom(card);

      const channelIds = uniq([mapping && mapping.channelId, ...dom.ids]);
      const handles = uniq([mapping && mapping.channelHandle, ...dom.handles]);
      const names = uniq([mapping && mapping.channelName, ...dom.names]);

      return {
        cardType: 'VIDEO',
        videoId: vid,
        mapping,
        channelIds,
        handles,
        names,
        known: channelIds.length > 0 || handles.length > 0 || names.length > 0
      };
    }
  };

  // ==========================================
  // Module 4: Renderer Filter
  // ==========================================
  function setAttr(el, name, value) {
    if (value === null || value === undefined || value === '') {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  }

  const RendererFilter = {
    apply(card) {
      if (!card || !card.setAttribute || !card.isConnected) return;
      if (card.closest(PLAYER_SELECTOR)) return;

      const identity = IdentityEngine.resolve(card);
      let state = 'KEEP';
      let reason = '';

      if (identity.cardType === 'SHORTS') {
        state = 'HIDE'; reason = 'SHORTS';
      } else if (identity.cardType === 'VIDEO' && BlockEngine.isBlocked(identity)) {
        state = 'HIDE'; reason = 'BLOCKED';
      } else if (ViewFilterEngine.isBelowThreshold(card, identity)) {
        state = 'HIDE'; reason = 'VIEWS';
      } else if (identity.cardType === 'VIDEO' && !identity.known) {
        state = 'WAIT';
      }

      setAttr(card, 'data-filter-state', state);
      setAttr(card, 'data-filter-reason', reason);
      // 除錯用：在 DevTools 檢查卡片時可看到辨識出的頻道
      setAttr(card, 'data-filter-who',
        identity.channelIds[0] || identity.handles[0] || identity.names[0] || '');
    },

    recheckAllCards() {
      queryAllCards(document).forEach(card => this.apply(card));
    }
  };

  function queryAllCards(rootNode) {
    if (!rootNode) return [];
    const roots = new Set();
    rootNode.querySelectorAll(CARD_SELECTOR).forEach(el => {
      if (el.closest(PLAYER_SELECTOR)) return;
      roots.add(el.closest(CARD_ROOT_SELECTOR) || el);
    });
    return Array.from(roots);
  }

  // ==========================================
  // 觸發時機
  // ==========================================
  let recheckTimer = null;
  function scheduleRecheck(delay) {
    if (recheckTimer) return; // 節流：已排程就不重複排
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      RendererFilter.recheckAllCards();
    }, delay === undefined ? 150 : delay);
  }

  function isRelevantNode(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = node.tagName.toLowerCase();
    if (tag.includes('renderer') || tag.includes('view-model') || tag.includes('lockup')) return true;
    return Boolean(node.firstElementChild && node.querySelector(CARD_SELECTOR));
  }

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (isRelevantNode(node) && !(node.closest && node.closest(PLAYER_SELECTOR))) {
          scheduleRecheck();
          return;
        }
      }
    }
  });
  // document_start 時 body 可能還不存在，直接觀察 documentElement
  observer.observe(document.documentElement, { childList: true, subtree: true });

  // 保險：YouTube 會「原地」重複利用卡片元素換內容，不一定觸發新增節點，定期補檢查
  setInterval(() => {
    if (document.visibilityState === 'visible') scheduleRecheck(0);
  }, 2000);

  ['yt-navigate-finish', 'yt-page-data-updated'].forEach(type => {
    window.addEventListener(type, () => {
      scheduleRecheck(50);
      setTimeout(() => scheduleRecheck(0), 800);
    });
  });

  window.addEventListener('YT_MAPPING_BROADCAST', (e) => {
    let detail = e.detail;
    if (typeof detail === 'string') {
      try { detail = JSON.parse(detail); } catch (err) { return; }
    }
    const mappings = detail && detail.mappings;
    if (Array.isArray(mappings) && IdentityEngine.addMappings(mappings) > 0) {
      scheduleRecheck(50);
    }
  });

  // ==========================================
  // 設定同步
  // ==========================================
  chrome.storage.local.get(['blockedChannels', 'minViews'], (res) => {
    BlockEngine.updateList(res.blockedChannels || []);
    ViewFilterEngine.updateMinViews(res.minViews || 0);
    RendererFilter.recheckAllCards();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let needRecheck = false;
    if (changes.blockedChannels) {
      BlockEngine.updateList(changes.blockedChannels.newValue || []);
      needRecheck = true;
    }
    if (changes.minViews) {
      ViewFilterEngine.updateMinViews(changes.minViews.newValue || 0);
      needRecheck = true;
    }
    if (needRecheck) RendererFilter.recheckAllCards();
  });

  // ==========================================
  // 與 popup 溝通
  // ==========================================
  function getCurrentChannel() {
    let cid = null;
    let handle = null;
    let name = null;

    const owner =
      document.querySelector('ytd-watch-metadata ytd-video-owner-renderer') ||
      document.querySelector('ytd-watch-flexy ytd-video-owner-renderer') ||
      document.querySelector('ytd-watch-metadata #owner, #owner');

    if (owner) {
      const handleA = owner.querySelector('a[href*="/@"]');
      if (handleA) {
        const m = (handleA.getAttribute('href') || '').match(/\/(@[^\/?#]+)/);
        if (m) handle = safeDecode(m[1]);
      }
      const channelA = owner.querySelector('a[href*="/channel/UC"]');
      if (channelA) {
        const m = (channelA.getAttribute('href') || '').match(/\/channel\/(UC[a-zA-Z0-9_-]{22})/);
        if (m) cid = m[1];
      }
      const nameEl =
        owner.querySelector('ytd-channel-name #text a') ||
        owner.querySelector('ytd-channel-name #text') ||
        owner.querySelector('#channel-name, ytd-channel-name');
      if (nameEl) name = firstLine(nameEl.textContent) || null;
    }

    // sniffer 從 /next 或 ytInitialData 取得的上傳者資訊較新（SPA 換頁時 DOM 可能還沒更新）
    const vid = new URLSearchParams(window.location.search).get('v');
    const m = vid ? IdentityEngine.apiMap.get(vid) : null;
    if (m) {
      cid = m.channelId || cid;
      handle = m.channelHandle ? safeDecode(m.channelHandle) : handle;
      name = m.channelName || name;
    }

    return {
      channelId: cid,
      handle,
      authorName: name,
      isWatchPage: window.location.pathname.startsWith('/watch')
    };
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'FORCE_RECHECK') {
      if (request.blockedChannels) BlockEngine.updateList(request.blockedChannels);
      if (request.minViews !== undefined) ViewFilterEngine.updateMinViews(request.minViews);
      RendererFilter.recheckAllCards();
      sendResponse({ success: true });
    } else if (request.action === 'GET_CURRENT_CHANNEL') {
      sendResponse(getCurrentChannel());
    }
  });

  window.dispatchEvent(new CustomEvent('YT_REQUEST_CACHE'));
  scheduleRecheck(0);
})();

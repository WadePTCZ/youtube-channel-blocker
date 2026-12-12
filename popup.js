document.addEventListener('DOMContentLoaded', async () => {
  const channelInfo = document.getElementById('channelInfo');
  const blockCurrentBtn = document.getElementById('blockCurrentBtn');
  const minViewsInput = document.getElementById('minViews');
  const blacklistText = document.getElementById('blacklist');
  const saveBtn = document.getElementById('saveBtn');
  const status = document.getElementById('status');

  const UC_RE = /^UC[a-zA-Z0-9_-]{22}$/;

  const current = { channelId: null, handle: null, name: null };
  let blockedList = [];

  // ---------- 工具 ----------
  function safeDecode(s) {
    try { return decodeURIComponent(s); } catch (e) { return s; }
  }

  function normalizeHandle(h) {
    if (!h) return null;
    let s = safeDecode(String(h).trim()).replace(/^\/+/, '').replace(/^@+/, '');
    s = s.split(/[\/?#\s]/)[0];
    return s ? '@' + s : null;
  }

  function normName(s) {
    return String(s || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function decodeHtml(s) {
    return new DOMParser().parseFromString(s, 'text/html').documentElement.textContent;
  }

  // 兩筆黑名單項目是否指同一個東西（Handle 不分大小寫/編碼、名稱忽略空白差異）
  function sameEntry(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const aIsId = UC_RE.test(a), bIsId = UC_RE.test(b);
    if (aIsId || bIsId) return false;
    const aIsHandle = a.trim().startsWith('@'), bIsHandle = b.trim().startsWith('@');
    if (aIsHandle && bIsHandle) {
      return (normalizeHandle(a) || '').toLowerCase() === (normalizeHandle(b) || '').toLowerCase();
    }
    if (!aIsHandle && !bIsHandle) return normName(a) === normName(b);
    return false;
  }

  const listHas = (list, key) => Boolean(key) && list.some(item => sameEntry(item, key));

  // 把使用者輸入的一行分類：Channel ID / @Handle / 頻道網址 / 頻道名稱
  function classifyLine(line) {
    const s = line.trim();
    if (!s) return null;

    const url = s.match(/youtube\.com\/(?:channel\/(UC[a-zA-Z0-9_-]{22})|(@[^\/?#\s]+))/i);
    if (url) {
      if (url[1]) return { type: 'id', value: url[1] };
      const h = normalizeHandle(url[2]);
      return h ? { type: 'handle', value: h } : null;
    }
    if (UC_RE.test(s)) return { type: 'id', value: s };
    if (s.startsWith('@')) {
      const h = normalizeHandle(s);
      return h ? { type: 'handle', value: h } : null;
    }
    // 沒有 @ 的文字一律視為「頻道名稱」，不再誤當成 Handle 去解析
    return { type: 'name', value: s.replace(/\s+/g, ' ') };
  }

  // 解析 @Handle → Channel ID + 頻道名稱
  async function resolveHandleDetails(handle) {
    const h = normalizeHandle(handle);
    if (!h) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const path = '@' + encodeURIComponent(h.slice(1));
      const res = await fetch(`https://www.youtube.com/${path}`, { signal: controller.signal });
      if (!res.ok) return null;
      const text = await res.text();

      let cid = null;
      const idPatterns = [
        /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{22})"/,
        /"externalId":"(UC[a-zA-Z0-9_-]{22})"/,
        /<meta itemprop="identifier" content="(UC[a-zA-Z0-9_-]{22})"/,
        /"channelId":"(UC[a-zA-Z0-9_-]{22})"/,
        /"browseId":"(UC[a-zA-Z0-9_-]{22})"/
      ];
      for (const re of idPatterns) {
        const m = text.match(re);
        if (m) { cid = m[1]; break; }
      }

      let title = null;
      let tm = text.match(/<meta property="og:title" content="([^"]*)"/);
      if (!tm) tm = text.match(/<meta name="title" content="([^"]*)"/);
      if (tm) {
        title = decodeHtml(tm[1]).trim();
      } else {
        const jm = text.match(/"channelMetadataRenderer":\{"title":("(?:[^"\\]|\\.)*")/);
        if (jm) { try { title = JSON.parse(jm[1]).trim(); } catch (e) {} }
      }
      if (!title || title === 'YouTube') title = null;

      return { channelId: cid, handle: h, title };
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------- 初始化 ----------
  const data = await chrome.storage.local.get(['blockedChannels', 'minViews']);
  blockedList = (data.blockedChannels || []).filter(x => typeof x === 'string');
  blacklistText.value = blockedList.join('\n');
  minViewsInput.value = data.minViews || '';

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  function askTab(msg) {
    return new Promise(resolve => {
      chrome.tabs.sendMessage(tab.id, msg, res => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(res);
      });
    });
  }

  function refreshBlockButton() {
    const keys = [current.channelId, current.handle, current.name].filter(Boolean);
    const blocked = keys.some(k => listHas(blockedList, k));
    if (blocked) {
      blockCurrentBtn.textContent = '✅ 已在黑名單 (點擊解除)';
      blockCurrentBtn.className = 'btn-unblock';
    } else {
      blockCurrentBtn.textContent = '🚫 一鍵封鎖此頻道';
      blockCurrentBtn.className = 'btn-block';
    }
    return blocked;
  }

  if (tab && tab.id && tab.url && /youtube\.com\/watch/.test(tab.url)) {
    const res = await askTab({ action: 'GET_CURRENT_CHANNEL' });
    if (!res || !res.isWatchPage) {
      channelInfo.textContent = '未進入影片播放頁面（或頁面尚未載入完成，請重新整理）';
    } else {
      current.handle = normalizeHandle(res.handle);
      current.name = res.authorName ? res.authorName.trim() : null;
      current.channelId = res.channelId && UC_RE.test(res.channelId) ? res.channelId : null;

      if (!current.channelId && current.handle) {
        channelInfo.textContent = `解析中 (${current.handle})...`;
        const details = await resolveHandleDetails(current.handle);
        if (details) {
          current.channelId = details.channelId;
          if (details.title && !current.name) current.name = details.title;
        }
      }

      if (current.channelId || current.handle || current.name) {
        const displayName = current.name || current.handle || current.channelId;
        channelInfo.textContent = `${displayName} [${current.channelId || current.handle || '未取得 ID'}]`;
        refreshBlockButton();
        blockCurrentBtn.style.display = 'block';
      } else {
        channelInfo.textContent = '未能辨識此影片的頻道';
      }
    }
  } else {
    channelInfo.textContent = '請在影片播放頁使用一鍵封鎖';
  }

  // ---------- 1. 一鍵封鎖 / 解除（同時存 ID、Handle、頻道名稱） ----------
  blockCurrentBtn.addEventListener('click', () => {
    const keys = [current.channelId, current.handle, current.name].filter(Boolean);
    if (keys.length === 0) return;

    const isBlocked = keys.some(k => listHas(blockedList, k));
    if (isBlocked) {
      blockedList = blockedList.filter(item => !keys.some(k => sameEntry(item, k)));
      showStatus('已解除封鎖');
    } else {
      keys.forEach(k => { if (!listHas(blockedList, k)) blockedList.push(k); });
      showStatus('已成功封鎖頻道！');
    }

    refreshBlockButton();
    blacklistText.value = blockedList.join('\n');
    saveAndNotify(blockedList, parseInt(minViewsInput.value, 10) || 0);
  });

  // ---------- 2. 儲存設定 ----------
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    saveBtn.textContent = '儲存中...';

    const previous = blockedList.slice();
    const result = [];
    const toResolve = [];

    blacklistText.value.split('\n').forEach(line => {
      const c = classifyLine(line);
      if (!c) return;
      result.push(c.value);
      // 只解析「這次新加入」的 Handle，舊的之前已補過 ID 與名稱
      if (c.type === 'handle' && !listHas(previous, c.value) && !toResolve.includes(c.value)) {
        toResolve.push(c.value);
      }
    });

    const failed = [];
    if (toResolve.length > 0) {
      saveBtn.textContent = `正在解析 ${toResolve.length} 個 Handle...`;
      const details = await Promise.all(toResolve.map(h => resolveHandleDetails(h)));
      details.forEach((d, i) => {
        if (!d || !d.channelId) failed.push(toResolve[i]);
        if (d && d.channelId) result.push(d.channelId);
        if (d && d.title) result.push(d.title);
      });
    }

    const deduped = [];
    result.forEach(v => { if (!listHas(deduped, v)) deduped.push(v); });

    blockedList = deduped;
    blacklistText.value = blockedList.join('\n');
    const minViews = parseInt(minViewsInput.value, 10) || 0;

    saveAndNotify(blockedList, minViews);
    refreshBlockButton();
    saveBtn.disabled = false;
    saveBtn.textContent = '儲存設定';

    if (failed.length > 0) {
      showStatus(`已儲存，但無法解析：${failed.join('、')}`, true);
    } else {
      showStatus('設定已儲存！');
    }
  });

  function saveAndNotify(list, minViews) {
    chrome.storage.local.set({ blockedChannels: list, minViews }, () => {
      if (tab && tab.id) {
        chrome.tabs.sendMessage(tab.id, { action: 'FORCE_RECHECK', blockedChannels: list, minViews }, () => {
          if (chrome.runtime.lastError) { /* 非 YouTube 分頁，忽略 */ }
        });
      }
    });
  }

  let statusTimer = null;
  function showStatus(text, isWarning) {
    status.textContent = text;
    status.style.color = isWarning ? '#b06000' : '#188038';
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { status.textContent = ''; }, isWarning ? 5000 : 2000);
  }
});

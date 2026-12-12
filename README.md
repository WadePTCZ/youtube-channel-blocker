# YouTube Channel Blocker

一個 Chrome 擴充功能（Manifest V3），用來清理 YouTube 的推薦內容：

- **封鎖指定頻道**：被封鎖頻道的影片在所有頁面都會被隱藏。
- **觀看次數門檻**：低於門檻的影片只在**首頁**和**影片頁右側推薦欄**隱藏。
- **隱藏 Shorts**：Shorts 卡片和整排 Shorts 一律隱藏。

## 功能

### 頻道封鎖

黑名單一行寫一筆，支援以下格式：

| 格式 | 範例 | 說明 |
| --- | --- | --- |
| Channel ID | `UCxxxxxxxxxxxxxxxxxxxxxx` | 24 碼、以 `UC` 開頭，最精準 |
| @Handle | `@example` | 新加入的 Handle 在儲存時會自動查出 Channel ID 與頻道名稱，一併加入黑名單 |
| 頻道網址 | `https://www.youtube.com/@example`<br>`https://www.youtube.com/channel/UC...` | 自動轉成 Handle 或 Channel ID |
| 頻道名稱 | `某某頻道` | 沒有 `@` 的文字一律視為頻道名稱，需完全相符 |

封鎖在所有頁面都生效，包括首頁、右側推薦欄、搜尋、訂閱、觀看紀錄、喜歡的影片。

### 一鍵封鎖

在影片播放頁（`youtube.com/watch`）打開擴充功能視窗，會顯示目前影片的頻道。按「🚫 一鍵封鎖此頻道」會同時存入 Channel ID、Handle 與頻道名稱；已封鎖的頻道再按一次即可解除。

### 觀看次數門檻

設定最低觀看次數後，低於門檻的影片只在以下兩個地方隱藏：

- 首頁
- 影片頁右側推薦欄

喜歡的影片、觀看紀錄、搜尋、訂閱、頻道頁都不套用門檻。留空或填 `0` 表示不限制。

觀看次數可辨識中英文格式，例如「1.2萬 次觀看」、「3億次觀看」、「1.5K views」、「2M views」，以及直播的「N 人正在觀看」。

## 安裝

本擴充功能未上架 Chrome 線上應用程式商店，需以開發人員模式載入：

1. 下載本專案（`git clone` 或 Code → Download ZIP 後解壓縮）。
2. 開啟 `chrome://extensions`。
3. 打開右上角的「開發人員模式」。
4. 按「載入未封裝項目」，選擇本專案資料夾。

更新程式碼後，到 `chrome://extensions` 對本擴充功能按「重新載入」，再重新整理 YouTube 分頁。

## 使用方式

點瀏覽器工具列上的擴充功能圖示，視窗分為三區：

1. **當前頻道**：在影片播放頁才會出現一鍵封鎖按鈕。
2. **觀看次數門檻過濾**：輸入最低觀看次數。
3. **封鎖黑名單**：直接編輯清單。

修改後按「儲存設定」，目前的 YouTube 分頁會立即重新過濾。

## 運作原理

```
YouTube 頁面資料                      sniffer.js（MAIN world）
  ytInitialData            ───►   解析影片卡片資料，建立
  yt-navigate-finish 事件            videoId → 頻道 ID / Handle / 名稱 / 觀看次數
  /youtubei/v1/browse|next|search        對照表
                                          │  CustomEvent: YT_MAPPING_BROADCAST
                                          ▼
                                  content.js（ISOLATED world）
                                    結合對照表與 DOM 辨識每張卡片
                                    在卡片上標記 data-filter-state
                                          │
                                          ▼
                                  style.css
                                    [data-filter-state="HIDE"] { display: none }
```

- **sniffer.js** 在頁面環境執行，讀取 YouTube 自己的資料（首次載入的 `ytInitialData`、SPA 換頁事件、捲動載入時的 API 回應），整理出每部影片的頻道資訊與觀看次數。支援舊版卡片（`videoRenderer`、`compactVideoRenderer`、`gridVideoRenderer`）與新版 `lockupViewModel`。
- **content.js** 在擴充功能環境執行，用 `MutationObserver` 監看新出現的卡片，從對照表與 DOM 找出頻道身分，再決定隱藏或保留。
- **style.css** 只透過屬性選擇器隱藏卡片，不刪除也不搬動 YouTube 的 DOM 元素。
- **popup.html / popup.js** 是設定視窗，設定存在 `chrome.storage.local`。

### 權限

| 權限 | 用途 |
| --- | --- |
| `storage` | 儲存黑名單與觀看次數門檻 |
| `*://*.youtube.com/*` | 在 YouTube 頁面執行過濾，以及把 @Handle 解析成 Channel ID |

本擴充功能不會把任何資料送到 YouTube 以外的地方。

## 檔案結構

```
.
├── manifest.json   擴充功能設定（Manifest V3）
├── sniffer.js      MAIN world：攔截 YouTube 資料，建立影片 → 頻道對照表
├── content.js      ISOLATED world：辨識卡片、套用封鎖與觀看次數過濾
├── style.css       隱藏被標記的卡片與 Shorts 區塊
├── popup.html      設定視窗介面
└── popup.js        設定視窗邏輯（一鍵封鎖、Handle 解析、儲存）
```

## 除錯

如果有影片沒被擋住，在該卡片上按右鍵 →「檢查」，查看卡片元素上的屬性：

| 屬性 | 值 | 意義 |
| --- | --- | --- |
| `data-filter-state` | `HIDE` | 已隱藏 |
| | `KEEP` | 判定保留 |
| | `WAIT` | 還沒辨識出頻道 |
| `data-filter-reason` | `BLOCKED` / `VIEWS` / `SHORTS` | 隱藏原因：黑名單 / 觀看次數 / Shorts |
| `data-filter-who` | 頻道 ID、Handle 或名稱 | 程式辨識出的頻道 |

`data-filter-who` 和黑名單內容對不上時，通常就是漏擋的原因。

## 已知限制

- **頻道名稱需完全相符**：比對時會忽略大小寫與多餘空白，但簡體和繁體視為不同名稱，例如「烽火照东南」和「烽火照東南」。能用 Channel ID 或 @Handle 時，優先用這兩種。
- **右側推薦欄多半只有頻道名稱**：新版推薦欄卡片通常沒有頻道連結，只能用名稱比對。用一鍵封鎖或 @Handle 加入時，能取得頻道名稱的話會一併存入。
- **Shorts 一律隱藏**，目前沒有開關。
- **依賴 YouTube 頁面結構**：YouTube 改版後可能需要更新選擇器或資料解析邏輯。

## 版本紀錄

### v1.1.0

- 修正：右側推薦欄改用新版 `yt-lockup-view-model` 卡片後，被封鎖頻道的影片沒有被隱藏。這種卡片沒有頻道連結和頻道 ID，現在改讀卡片 metadata 第一列的頻道名稱，`sniffer.js` 也會解析 `lockupViewModel` 資料。
- 修正：觀看次數門檻原本在頻道頁以外的所有頁面都生效，現在只在首頁和影片頁右側推薦欄生效。
- 修正：一鍵封鎖會連提示框文字一起抓，把頻道名稱存成「名稱名稱」，導致永遠比對不到。
- 修正：每次儲存設定時，沒有 `@` 的頻道名稱會被誤當成 Handle 自動補上 `@` 再上網查詢。

#### 從 v1.0 升級

- 在 v1.0 用一鍵封鎖加入、名稱被存成「名稱名稱」的頻道，請到該頻道的影片頁按一次解除、再按一次封鎖。
- 黑名單裡如果有 v1.0 儲存設定時自動產生的 `@中文名稱` 項目，可以手動刪除。

# TFDA 藥品資訊查詢系統 (TFDA Drug Info Search)

[English](README.md) | **繁體中文**

[![Live Demo](https://img.shields.io/badge/Live%20Demo-Click%20Here-2563eb?style=flat-square)](https://liangrxdev.github.io/TFDA-drug-info-search/)
[![License](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![HTML5](https://img.shields.io/badge/HTML5-E34F26.svg?style=flat-square&logo=html5&logoColor=white)]()
[![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E.svg?style=flat-square&logo=javascript&logoColor=black)]()
[![Python](https://img.shields.io/badge/Python-3.10+-3776ab.svg?style=flat-square&logo=python&logoColor=white)]()
[![GitHub Actions](https://img.shields.io/badge/GitHub%20Actions-2088FF.svg?style=flat-square&logo=github-actions&logoColor=white)]()

## 系統架構結論

本專案為無伺服器 (Serverless) 之純靜態網頁應用程式 (SPA)。核心機制為透過 GitHub Actions 定期觸發 Python 資料處理腳本，自食藥署 (TFDA) 介接原始開放資料，進行預先清洗 (Pre-fetch & Cleansing) 並生成輕量化靜態 JSON 快取檔。此架構徹底解決了直接於前端請求政府 API 所面臨的 CORS 限制、高網路延遲及瀏覽器記憶體溢出 (OOM) 等物理限制，實現毫秒級的客戶端檢索效能。

## 前端介面特色 (Frontend Features)

針對臨床醫療人員與一般民眾的查詢痛點，本專案前端具備以下工程與體驗優勢：

* 🚀 **毫秒級檢索效能 (In-Memory Search)：** 放棄傳統 API 往返查詢。當使用者載入網頁時，輕量化 JSON 已快取至本地，所有中英文模糊搜尋皆在記憶體內瞬間完成，達成「所打即所得」的零延遲體驗。
* 🔎 **品名／成分／ATC 搜尋範圍 (Search Scope)：** 除中英文品名外，可切換以**成分**檢索，直接比對原始 `ingredients` 欄位，故 `AMLODIPINE` 亦可命中 `AMLODIPINE (AS BESYLATE)`。此舉可涵蓋品名不含成分字串的商品名（如「脈優」），成分檢索之結果集顯著大於品名檢索。預設維持「品名」範圍，避免如 ACETAMINOPHEN 等常見成分之複方製劑稀釋品名查詢結果。
* 🏷️ **ATC 碼搜尋：** 以開頭相符比對健保 ATC 碼，支援找同類藥與精確查詢兩種用途：`C09` 列出整個 RAS 類，`C09CA01` 只列 losartan。結果上方附 **ATC 分組摘要表**（代碼／成分／品項數），點代碼即縮小到該組，解決卡片上限 30 筆看不到整類的問題。需注意以下限制：
  * ATC 碼**只來自健保署資料**，非健保品項以 ATC 搜不到。結果上方固定顯示此說明。
  * 健保只登載到上層的代碼（如只到 `N07CA`）**不列入**較深一層的查詢，只提示筆數，因為這些品項可能是同類別的其他藥。
  * 「全部」範圍刻意不併入 ATC 比對。

  設計見 `docs/plan-atc-search.md`。
* 🌐 **美國處方藥仿單參考（openFDA）：** 藥品卡片內的摺疊區塊。依成分與給藥途徑，比對 openFDA 收錄的美國處方藥仿單，顯示**代表仿單**的 Boxed Warning、懷孕、哺乳原文，並附 DailyMed 連結。代表仿單以 NDA/BLA 原廠仿單優先。
  * 比對規則刻意**嚴格**：反離子鹽與水合物視為相同；酯類與前驅藥保留差異；複方須成分集合完全相等。
  * 只做**正面陳述**：openFDA 約三成現行處方藥仿單缺結構化欄位，「未找到 Boxed Warning」不代表沒有。
  * 區塊頂端固定警示「非本品項的台灣核准資訊」。

  規格與驗收紀錄見 `docs/plan-us-label.md`。
* 💡 **搜尋建議 (Autosuggest)：** 輸入 2 字以上即時提示，分「成分／品名」兩區（輸入像 ATC 碼且 ≥3 碼時另有「以 ATC 搜尋」）並標示成分對應之品項筆數，支援鍵盤上下鍵選取。索引於資料載入後建立一次（現況約 3.7K 個相異成分、42K 個品名；此規模隨每週資料更新浮動，實際筆數以 `data_version.json` 為準）。成分建議於「品名」範圍下亦會出現，作為切換範圍之捷徑，點選後範圍鈕同步變更，不靜默改動結果集。
* ⚡ **極輕量化 (Zero Dependencies)：** 捨棄沈重的現代化框架 (如 React/Vue)，採用純 Vanilla JS 與原生 DOM 操作實作。核心渲染引擎極小化，顯著降低首次可互動時間 (Time to Interactive, TTI)。
* 📱 **響應式卡片設計 (Responsive UI)：** 採用 Mobile-first 策略開發，將龐雜的仿單資料轉化為結構化的「藥品資訊卡 (Drug Cards)」。無論於行動裝置或護理站桌機，皆能提供清晰的適應症、成分與用法用量閱讀體驗。
* 🔗 **跨資料集深度整合：** 介面層自動將「藥品許可證」、「原廠仿單連結 (PDF)」與「健保給付規定」等跨部會孤島資料進行視覺化綁定，大幅降低臨床藥師或醫師的資訊檢索成本。
* 📑 **給付規定全文與版本標示：** 有特殊給付規定的品項，卡片內直接展開該章節全文（擷取自健保署「完整給付規定」PDF），並在下方標示所依據的版本（如「115.10.22 版」）。PDF 超過 45 天未更新或版本不明時改為警示樣式，提醒以章節 PDF 為準。下方並列**條文版本日、資料建置日、條款生效日**三種日期與官方來源連結；條文含尚未生效的修訂時，該章另行警示。
  * **來源未列章節**時只中性標示「未列給付規定章節」，不寫成「無限制」：給付通則仍適用，並附健保署完整給付規定連結。
  * **查無條文**的章號逐一列出警示並附原文連結（有該章 PDF 就連該章，否則連完整給付規定頁）；只找到上層章節時，顯示上層條文並註明。
* 🏥 **院內清單標示與「限院內」：** 可上傳院內藥檔（`.xlsx` 第一張工作表或 `.csv`，UTF-8／Big5），查詢時在卡片標示「院內品項（院內代碼 XXX）」，並可勾選「限院內」。
  * 以**健保代號**（主）或**許可證字號**（輔）**完全相同**才標示；只有名稱相同者另標「可能為院內品項（名稱比對，未驗證）」，不納入限院內。代碼衝突或對不上的院內品項，在結果下方另列「院內清單有、但未對應到許可證」。
  * 「限院內」0 筆時明示「不代表院內無此藥」。清單匯入超過 90 天時摘要改為警示（只警示不停用）。
  * 欄位：藥名（`藥名`／`品名`／`中文品名`／`英文品名`）、院內代碼（`CODE`／`院內代碼`／`批價碼`／`藥碼`…，不分大小寫）、`健保代號`、`許可證字號`、`成分`。只保存這六欄，健保價、儲位等不保存。
  * 許可證字號比對會忽略全形半形、空白與**末尾的「號」**（HIS 常省略）；缺「第」或前導零不同仍不算相同。
  * 表頭沒有「許可證字號」時（例如 HIS 匯出的 `(沒有資料行名稱)`），若某欄過半數內容形如「…字第＋數字」，會自動當成許可證欄，匯入狀態會註明採用哪一欄。
  * 沒有品名但有許可證字號的列會保留：對上時以院內代碼顯示徽章；對不上則計入「略過：無藥名」，不列入未對應區塊（避免醫材等大量無名列灌入）。
  * 清單沒有健保代號欄時只能以許可證字號對應，健保代號表不會標院內碼；建議 HIS 匯出加上「健保代號」欄。
  * 清單**只存在這台裝置的瀏覽器**（IndexedDB），不上傳；清除網站資料後須重新匯入。

  規格見 `docs/plan-formulary-share.md`。
* 📲 **從其他 app 分享文字查詢：**
  * **Android**：將本站安裝為 App 後，在其他 app 選取藥名 → 分享 → 選「藥品查詢」，即以「全部」範圍搜尋。
    * 必須用 **Chrome** ⋮ →「**安裝應用程式**」（或頁面上的「安裝 App」）。「加到主畫面」建立的是捷徑，**不會**出現在分享選單。判斷方式：長按圖示有「應用程式資訊」、且「設定 → 應用程式」清單裡找得到「藥品查詢」才是 App。
    * 分享功能上線（2026-11-13）前就安裝的，請移除後重新安裝；已安裝的 App 不會立即更新 manifest。
    * 「藥品查詢」通常不在分享選單最上排，需往下捲到完整 App 清單。仍找不到時，在 Chrome 開 `chrome://webapks` 確認是否有「藥品查詢」這一筆（沒有＝裝成捷徑）。
  * **深連結**：`…/TFDA-drug-info-search/#q=藥名`（桌機或其他工具可直接連過來）。
  * **iOS**（不支援網頁 App 接收分享，改用「捷徑」）：捷徑 App 新增捷徑 → 設定「在分享工作表中顯示」、接收「文字」→ 動作「URL 編碼」（輸入：捷徑輸入）→「文字」填 `https://liangrxdev.github.io/TFDA-drug-info-search/#q=` 接上一步結果 →「打開 URL」。捷徑開的是 Safari，院內清單須在 Safari 匯入。
  * 分享文字只取第一個非空白行；超過 60 字只填入搜尋框不自動搜尋；不會自動刪改關鍵字（如去掉劑量）。分享內容不送到伺服器（由 Service Worker 轉成網址 `#` 後段並立即清除）。

## 客觀數據：系統技術棧與模組

| 模組屬性 | 技術實作 | 功能描述 |
| :--- | :--- | :--- |
| **前端展示層 (Frontend)** | HTML5, Vanilla JavaScript, CSS3 | 採事件驅動，依賴本地/CDN 快取之 `drugs_data.json` 進行記憶體內 (In-memory) 模糊搜尋與 DOM 渲染。 |
| **資料擷取層 (ETL)** | Python 3.x (`build_data.py`) | 負責串接 TFDA 開放資料 API (許可證、仿單等)，執行欄位過濾、合併與結構正規化；並依劑型與成分為每個品項產生美國仿單比對鍵。 |
| **美國仿單參考 (ETL)** | Python 3.x (`build_us_label.py`、`us_label.py`) | 下載 openFDA `/drug/label` **bulk 全量**（14 檔約 1.8 GB，逐檔核對清單筆數），計算每個鍵的代表仿單，輸出 `us_label_data.json`（gzip 約 1 MB）。採**全有或全無**：任何失敗即中止並保留上一版，主資料照常發布。 |
| **自動化排程 (CI/CD)** | GitHub Actions | `Build Drug Database`：每週排程執行兩段 ETL 並自動 Commit 變更。`Tests`：於 PR／push 時執行 pytest 與前端 jsdom 測試。 |
| **主機與網路 (Hosting)** | GitHub Pages | 負責靜態檔案派發 (CDN)，提供具備高可用性之 HTTPS 存取端點。 |

## 資料處理流程步驟 (Data Pipeline)

系統資料更新遵循以下自動化流程：
1. **排程觸發 (Trigger)：** GitHub Actions 每週一 UTC 10:37（台灣週一 18:37）啟動，週二 UTC 11:37（台灣 19:37）備援，GitHub 實際啟動可能晚數小時；`workflow_dispatch` 可手動觸發，push 到 main 且改動 ETL 腳本或 `nhi_payment_rules.pdf` 時也會觸發。
2. **依賴安裝 (Setup)：** 讀取 `requirements.txt` 安裝必要之 Python 模組。
3. **資料拉取 (Fetch)：** `build_data.py` 向 TFDA 伺服器發出 HTTP GET 請求，下載原始大型 JSON 資料集，並下載健保署用藥品項 CSV；給付規定章節全文則解析自 `nhi_payment_rules.pdf`（`pdftotext`），該檔於建置前由 `update_nhi_rules.py` 自動更新。
4. **資料清洗 (Cleanse)：** 移除前端展示無需之冗餘欄位，將資料體積極小化，並建立以「許可證字號」為關聯鍵之整合結構。每個來源章號都必須對到原章、上層章節或明確的「缺漏」標記，對不上即中止建置。
5. **靜態生成 (Build)：** 輸出精簡版之 `drugs_data.json` 覆寫原檔案。
6. **美國仿單參考 (US label)：** `build_us_label.py` 下載 openFDA bulk，計算後輸出 `us_label_data.json`。此步驟設 `continue-on-error`，失敗時 commit 前會還原上一版，不影響主資料發布。
7. **版控推播 (Deploy)：** 兩個資料檔任一內容有變動時，自動 Commit 並 Push 至 Main 分支，觸發 GitHub Pages 更新；只有時間戳改變時不 commit。

## 本地開發與環境建置步驟

若需於本地環境進行除錯或開發，請依循以下步驟：

### 1. 取得專案原始碼

```bash
git clone https://github.com/liangRXdev/TFDA-drug-info-search.git
cd TFDA-drug-info-search
```

### 2. 資料處理層開發 (Python)

需要 [uv](https://docs.astral.sh/uv/)。依賴由 `uv` 依 requirements 檔即時取用，毋須手動建立或啟動虛擬環境：

```bash
# 執行資料更新腳本，生成最新 drugs_data.json
uv run --with-requirements requirements.txt python build_data.py

# 執行美國仿單參考建置（需先有 drugs_data.json；會下載約 1.8 GB）
uv run --with-requirements requirements.txt python build_us_label.py

# 執行測試（requirements-dev.txt 含 pytest）
uv run --with-requirements requirements-dev.txt python -m pytest tests/ -q
```

### 3. 前端展示層開發 (UI)

因現代瀏覽器對於本地 `file://` 協定存在安全性限制（無法執行 `fetch()` 讀取本地 JSON），必須透過本地伺服器啟動：

```bash
# 使用 Python 內建 HTTP 伺服器
uv run python -m http.server 8000
```

完成後，於瀏覽器造訪 `http://localhost:8000` 即可預覽介面與測試搜尋功能。

前端測試以 jsdom 載入 `index.html` 與 `app.js`（需 Node 與 `npm ci`）：

```bash
npm test   # 執行 package.json 所列的 tests/*.spec.mjs（搜尋、給付規定、美國仿單、院內處方集、分享、離線行為、XSS 迴歸）
```

## 邏輯漏洞與維護注意事項

* **檔案體積監控：** 監控對象應為 **gzip 壓縮後之傳輸量**，而非磁碟上的原始檔案大小——GitHub Pages 預設啟用 gzip，兩者差距約 5 倍。2026-12 給付條文改為集中存放後，原始檔約 27MB、實際傳輸約 **5.1MB**（改版前 41MB／8.7MB）。建議以傳輸量 10MB 為警戒線。`us_label_data.json` 另計，預算為 gzip 3MB（2026-10 實測約 1MB），且只在首次展開仿單區塊時才載入。

  以下為 2026-07 資料檔 37.7MB 時的本機實測（8 核 / 16GB，Chrome）之各階段成本，可見**運算並非瓶頸，網路傳輸才是**：

  | 階段 | 耗時 |
  | :--- | ---: |
  | `JSON.parse`（37.7MB） | 102 ms |
  | 建立搜尋索引 | 163 ms |
  | 單次成分搜尋（953 筆命中） | 9 ms |
  | autosuggest 掃描（42K 品名） | 2 ms |

  JS heap 峰值約 138MB（桌機上限 4192MB，無虞）。**低階行動裝置之 heap 上限遠低於此，尚未實測**，若日後回報行動端崩潰，應優先從此處查起。
* **健保給付規定 PDF 自動更新，異常時須人工覆核：** 每次建置前，`update_nhi_rules.py` 從健保署固定附件網址下載「完整給付規定」，檢查完整性、版本日（取自 PDF 每頁頁首「(115.10.22更新)」）、頁數與章節數，全部通過才替換 `nhi_payment_rules.pdf`。下載失敗、版本倒退、同版但條文不同或章節缺漏時保留前版，原因寫入 job summary；需覆核者 workflow 標紅（主資料已照常發布）。**復原：** 附件網址失效時，自[健保署給付規定頁](https://www.nhi.gov.tw/ch/np-2508-1.html)取得新網址並改 `RULES_PDF_URL`；其他情形核對後以官方檔覆蓋 `nhi_payment_rules.pdf` 並 push。條文超過 45 天未更新時，建置與前端都會顯示警示。章節**連結**來自健保 CSV，不受 PDF 新舊影響。
* **API 端點穩定性：** `build_data.py` 依賴 TFDA 開放資料平台的 URL 結構與 JSON Key 命名。若政府端無預警更動 Schema，將導致 GitHub Actions 構建失敗，需隨時檢視 Action 執行日誌。
* **成分欄僅有英文：** TFDA 原始資料之 `ingredients` 欄位為英文成分名（鹽類寫於括號內，多成分以 `;;` 分隔），**不含中文**。故成分範圍無法以「阿莫西林」等中文檢索（實測回傳 0 筆）。若需支援，須另建中英成分對照表，非前端可自行解決。資料覆蓋率：全體約 88.7% 有成分，健保品項則幾乎全數（僅個位數缺漏）。**總筆數與健保品項數請一律以 `data_version.json` 的 `totalRecords` / `nhiRecords` 為準**，該檔於每次建置時重寫；此處不寫死絕對筆數，以免隨每週更新而過期。
* **資料快取策略 (SWR)：** `sw.js` 對資料檔（`drugs_data.json`、`us_label_data.json`，列於 `DATA_FILES`）採 stale-while-revalidate，**每個檔各有獨立的驗證函式與更新鎖**，驗證失敗就保留舊快取——先回快取使畫面立即可用，再於背景以 `If-None-Match` 條件請求確認新版。資料每週更新一次，故未變動時僅回 304（0 bytes），毋須重抓約 5MB。**若改動此策略，切勿退回 network-first**：那會使每次開啟 App 都重新下載整包資料。取得新版時以綠色橫幅提示使用者重新整理，不自動重載以免中斷查詢中的操作。

  註：Service Worker 於**首次**造訪時是在 `drugs_data.json` 請求發出後才完成註冊，故攔截不到該次請求、亦無從快取。**第 2 次**造訪才由 SW 接手並寫入快取，**第 3 次**起才進入 304 穩態。測試快取行為時若只重載一次會誤判為失效。
* **Service Worker 快取版本：** 修改 `index.html` 或 `app.js` 後**建議**同步提升 `sw.js` 之 `STATIC_CACHE` 版本號，但理由與直覺相反：

  | 情境 | 不升版號 | 升版號 |
  | :--- | :--- | :--- |
  | 線上使用者看到的頁面 | ✅ 新版 | ✅ 新版 |
  | 離線快取中的頁面 | ⚠️ 見下方說明 | ✅ 新版 |

  `index.html` 與 `app.js` 走 **network-first**（見 `sw.js` 末段），故**線上使用者一律取得最新頁面，與版本號無關**——升版號並非新功能生效的前提。真正的作用是刷新**離線副本**。

  > **⚠️ 此處行為已於 2026-07-20 變更，尚未重新實測。** 先前的實測結論是：network-first 分支中的 `cache.put` 為 fire-and-forget（未受 `waitUntil` 保護），SW 事件結束即遭丟棄，故離線副本**不會**更新，唯有升版號觸發 `install` 的 `addAll` 才會刷新。該缺陷已修正（`cache.put` 現已納入 `event.waitUntil`），理論上離線副本應能在一般瀏覽中自行更新，但**上表「不升版號」一欄的新行為尚未經實測驗證**，暫時維持升版號的建議。
  >
  > 另注意：`install` 的 `addAll` 預快取清單現含 `./app.js`，**新增靜態檔案時務必同步加入該清單**，否則離線時會缺檔而整站無法運作。**資料檔例外**：新增資料檔要加進 `sw.js` 的 `DATA_FILES`（並寫該檔的驗證函式），**不可**放進 install 清單，否則每次安裝 SW 都會預先下載整份資料。


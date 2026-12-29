# TFDA-drug-info-search — 專案規則

食藥署藥品資訊查詢系統。零建置靜態站（GitHub Pages）+ Python ETL + GitHub Actions。前端 vanilla JS，無 bundler、無框架。

> ⚠️ 與 `TFDA-drug-recall-dashboard` 的設定**相反**，別把規則搬錯邊：
> | | 本 repo | recall-dashboard |
> |---|---|---|
> | CSP | **有**（`index.html` meta，`script-src 'self'`） | 無 |
> | JS 位置 | 抽出為 `app.js` | inline |
> | 外部套件 | **零依賴** | jQuery + DataTables（需 SRI） |

---

## 風險排序：資料正確性 > XSS

本站供藥師臨床查詢，**無登入、無 session、無使用者資料**——XSS 竊取不到任何憑證。但錯誤的健保代號或支付價會直接誤導用藥。

所以修補優先序是「**污染資料的入口**」（如 `verify=False`、匹配邏輯）高於「渲染層」。安全掃描報告若把 XSS 排在資料正確性前面，照上述順序處理。

（渲染層仍已加固：`escapeHtml()` + `safeUrl()`，見下。）

## 三個會咬人的地方

1. **新增靜態檔 → 必須同步加入 `sw.js` 的 install 預快取清單**，否則離線時整站壞掉。
   CI 有關卡擋（`test.yml` 的 for 迴圈逐一 grep `index.html` / `formulary.js` / `app.js` / `manifest.json`）——**新增靜態檔時，記得把它一併加進那個 for 迴圈**，否則關卡形同虛設。`tests/share.spec.mjs` E6 另以執行 install 的方式驗證。

   **新增測試檔 → 必須加進 `package.json` 的 `test` 指令**（明列檔名，不會自動掃描）；`tests/share.spec.mjs` F1 會擋。

   **資料檔例外**：`drugs_data.json`、`us_label_data.json` 不進 install 預快取，走 `sw.js` 的 `DATA_FILES`（stale-while-revalidate、每檔各自的驗證函式與 single-flight 鎖）。新增資料檔要加進 `DATA_FILES`，不是 install 清單。

   **離線開啟頁面靠 `offlineFallback()`**：頁面網址是目錄（`…/TFDA-drug-info-search/`），預快取鍵卻是 `./index.html`，兩者不同；SW 每次改版會清掉舊快取，目錄網址的快取也一起消失。所以開啟頁面的請求找不到快取時，要改回預快取的 `index.html`（`tests/sw.spec.mjs` 釘住）。改 install 清單裡的 `index.html` 路徑時，要同步改這裡。

2. **改 `index.html` 或 `app.js` → 升 `sw.js` 的 `STATIC_CACHE` 版本**（目前 `tfda-static-v20`）。三個 cache 各自獨立編號（static / data / fonts），只升動到的那個。
   **清舊快取只刪自家三個家族前綴**（`OWN_PREFIXES`）：`liangrxdev.github.io` 由所有專案頁共用 origin，Cache Storage 不依 SW scope 隔離，`!ALL_CACHES.includes(k)` 會刪光同網域其他工具的快取（2026-09-12 修正）。不要縮成 `'tfda-'`——TFDA-drug-id-quiz 的快取也以它開頭。

3. **CSP 是 `<meta>` 標籤不是 `_headers`**。`script-src 'self'` 意味著**不能寫 inline `<script>` 或 inline event handler**（`onclick=` 等）——JS 一律進 `app.js`。這裡不需要算 hash（那是 pharmacy-portal 的做法）。

## 前端連結白名單

所有外部連結一律經 `safeUrl()`：限 `https` + `fda.gov.tw` / `nhi.gov.tw` 網域後綴，以及 `dailymed.nlm.nih.gov`（美國仿單參考區塊的導覽連結；只放行此完整子網域，不放寬到 `nih.gov`）。**未通過即不渲染**，不留下可點擊的壞連結。新增資料來源網域要同時改 `safeUrl()` 白名單與 CSP。

唯一例外：健保代號表的「健保藥價歷史 → 查看 ↗」（`priceHistoryUrl()`，2026-09-12 Phase 3）。目標是自家站 `https://liangrxdev.github.io/NHI-drug-price-history/?code=`，**前綴寫死**、代號須為 10 碼英數才產生連結——不是上游資料提供的 URL，所以**不要**為它放寬 `safeUrl()` 白名單。

## build_data.py 的刻意設計（勿收緊）

- **成分比對採寬鬆匹配**（空成分視為匹配成立）。收緊會使大量品項失去健保歸屬——**藥師查不到，比偶發誤配更危險**。現況 verified 98% / code-only 2%
- **健保代號首碼須與許可證類別相符**（`NHI_LEAD_KINDS`，2026-11-05）：A 藥製／B 藥輸／N 內衛藥製／J 菌疫製／K 菌疫輸／V 罕藥輸／W 罕藥製／X 罕藥舊制／Y 罕菌疫輸／Z 罕菌疫製。各類別自 1 起編號，只比號碼必撞號；這是**代號層**的檢查，與寬鬆的成分比對無關，不要因此收緊成分比對。未知首碼或抽不出類別時不排除。對應表為資料推論，建置輸出「健保代號類別不符」筆數突增時先查是否出現新首碼
- **放射性藥品 R 序列的鍵保留 R 前綴**（2026-11-14）：許可證 `衛部藥輸字第R00091號` ↔ 健保代號第 2 碼為 R（`BR00091223`，Xofigo）。R 序列自 1 起另編，類別仍是藥輸／藥製，`NHI_LEAD_KINDS` 分不開，只能靠鍵分開。對應規則推論自當時唯一一例（58 張 R 許可證中只有 Xofigo 在健保）；健保若出現第 2 碼為 R 卻不是放射性藥品的代號，會查不到，要回來看
- **罕藥舊制 X 代號：成分未驗證且該許可證另有非 X 代號 → 排除**（`drop_unverified_legacy_rare`，2026-11-14）：X 橫跨四種罕藥類別，`NHI_LEAD_KINDS` 分不開，鋅劑（ZINC 短於 5 字母）又抽不出成分 token。當時 X 匹配共 6 筆：4 筆 code-only 全錯（ZINCA／WILIZIN 頂層顯示 PROGLYCEM、TOBI），2 筆 verified 全對。**只有 X 代號的許可證不排除**（否則失去健保歸屬）；這是代號層規則，不是收緊成分比對
- **建置輸出「同一許可證匹配到多個 ATC」**（`report_multi_atc`，2026-11-14）：只供觀測、不改資料。上層代碼與其下層（D07AC／D07AC13）視為同一個。標 `⚠ code-only` 的優先看——成分沒比對過，其中 X 開頭（罕藥舊制）代號配到品名完全不同的藥就是撞號錯配；verified 的多半是健保對同品項不同規格登載了不同 ATC
- **重複許可證只留首筆**：已實測 3,685 列重複中 **0 列**與首筆有欄位差異，是純重複，無資料損失。不必再驗
- **支付價 `-` 不是髒資料**：975 筆「異常值」全部只有 `-` 一種，是健保署「無支付價」的既定慣例，已列入 `NO_PRICE_MARKERS`（`build_data.py:434`）
- 建置時間戳存 **`data_version.json`**，不在 `drugs_data.json` 的 `_meta` 裡
- **相對降幅守門**（`MAX_RECORD_DROP_RATIO = 0.10`，2026-11-09）：寫檔前與上一版 `data_version.json` 比較 `totalRecords`／`nhiRecords`，任一降 >10% 即中止（防上游 200 但截斷）。真實大量註銷時用 workflow_dispatch 勾選 `allow_record_drop` 重跑（設 `ALLOW_RECORD_DROP=1`）；排程／push 永不放行，有 pytest 擋。上一版缺檔或壞值時略過，不阻擋
- **章節編號重複依文件順序挑選**（`dedupe_chapter_matches`，2026-11-09）：真實 PDF 沒有目錄，重複全來自內文片段（PCSK9 申請表、引用句、附件表），「後者覆蓋」選錯 5/7。排除重複編號後取前後各 3 個鄰居，前鄰 < 本號、後鄰 > 本號各 1 分，**缺鄰居不給分**，同分取後者；被排除的片段不當切點。兩個踩過的坑：只比 1 個鄰居且「缺鄰居視為通過」時，**poppler（CI）**抽字的附件 9.32.2 是全文最後一個編號，會與真章節同分而選錯——**本機 Git 附的 pdftotext 是 xpdf 4.00，與 CI 的 poppler 排版不同，重現 CI 須用 poppler**；只比前鄰在真實資料上看不出差異，但測試釘住兩側都要比。建置輸出以 ✓／✗ 標示採用者，PDF 改版後看一眼
- **給付規定 PDF 由 `update_nhi_rules.py` 自動更新**（issue #36，2026-12-27）：在同一個 job 的 `build_data.py` 之前執行（`GITHUB_TOKEN` 的 push 不觸發其他 workflow，不可拆開）。健保署**說明頁**有 Cloudflare 驗證（403），**固定附件網址**沒有；改版在同一網址換檔。**附件網址失效時回 302 轉首頁、不是 404**，所以 `allow_redirects=False` 不可拿掉。全部檢查通過才以 `os.replace` 換檔，其餘保留前版。同版但條文不同一律保留前版待覆核（官方曾同版換檔）；同版且章節內容相同視為無異動、不換檔。需覆核者由 workflow 最後一步標紅，暫時性網路失敗只警示
  - **復原**：網址失效 → 自[官方說明頁](https://www.nhi.gov.tw/ch/np-2508-1.html)取得新附件網址，改 `RULES_PDF_URL`；其他被擋情形 → 人工核對後以官方檔覆蓋 `nhi_payment_rules.pdf` 並 push（檔名固定，版本不靠檔名），下次比對為相同檔案即恢復正常。章節真的大量刪減時，另以 `allow_record_drop` 重跑
- **章節數守門**（`MAX_CHAPTER_DROP_RATIO = 0.02`）：與上一版 `drugs_data.json` 檔頭的 `_meta.chaptersTotal` 比較，故 `_meta` 必須維持在檔頭（有 pytest 擋）。章節歸零一律中止（含首次建置、讀不到前版章節數時），`ALLOW_RECORD_DROP` 也不放行
- **給付條文集中存放**（issue #37，2026-12-28）：全文在 `drugs_data.json` 頂層的 `chapters`（章號 → `title`／`content`／`table`），品項的 `chapterDetails` 只有 `chapter`／`matched`。**必須與 `data` 同檔**，拆檔會讓品項對到不同版本的條文。`app.js` 的 `resolveChapter()` 同時支援條文內嵌於品項的舊格式（SW 先回舊快取，改版後首次開啟必然遇到），不可移除
  - **每個來源章號都留一筆查找結果**（issue #41）：原章 `{chapter}`／父章 `{chapter, matched}`／查無條文 `{chapter, missing: true}`。`missing` 只代表「章節庫正常、但沒有這章」；章節庫為空、引用對不到、漏記章號都是**資料異常**，建置中止（`check_chapter_records`、`referenced_chapters`；`matched` 須為最近的上層，不可與 `missing` 並存），不可用 `missing` 蓋過去。前端同樣分 `absent`／`corrupt` 兩種警示；舊資料檔漏記的章號由 `chapterEntries()` 以 `nhiChapter` 補回
  - **章節欄空白只能說「未列給付規定章節」**，不可寫成「無特殊限制」或用綠色提示——給付通則仍適用
  - 附表自行首「附表一」起切除；找不到附表起點或單章超過 `MAX_CHAPTER_CHARS`（6 萬字）→ 新 PDF 拒收、建置中止（`chapter_text_problems`，兩處共用）
  - 一行有三欄以上的章節標 `table`，前端警示欄位可能錯位；依空白間距推論，PDF 改版後看一眼建置輸出的章節清單
- **給付規定版本日**取自每頁頁首「(115.10.22更新)」（`parse_rules_version`，與 `parse_chapters` 剔除頁首共用同一樣式），存 `_meta.nhiRulesVersion`（ISO）——它隨章節內容變，不是建置時間戳，所以不放 `data_version.json`。超過 `NHI_RULES_STALE_DAYS = 45` 天或抽不到版本 → 建置印 `::warning::` 並寫進 job summary，**只警示不中止**；前端在章節全文下方標示版本，過期／版本不明時改成警示樣式。`app.js` 有同名常數，有 pytest 擋
- **三種日期分開標示**（issue #36）：條文版本日（`_meta.nhiRulesVersion`）、資料建置日（`data_version.json` 的 `generatedAt`，資料無變動時不更新）、條款生效日（條文內括號日期）。健保署會提前公布含未生效修訂的全文，前端 `pendingEffectiveDates()` 依使用者當日日期警示；只認「括號內全是日期」者，不要放寬——「於114/5/1前」是期限、`184/55/22 mcg` 是劑量
- **`data_version.json` 的時間是未標時區的 UTC**，前端一律用 `twBuildDate()`／`buildDateText()` 轉台灣日期，不要直接 `new Date()`

改匹配或日期邏輯前**先看 `tests/` 釘住的行為**——那些測試就是規格。

## 美國處方藥仿單參考（openFDA）

規格：`docs/plan-us-label.md`（§6 對應規則與狀態、§9 驗收）。`us_label.py` 為純規則，`build_us_label.py` 下載 openFDA **bulk**（不是 API 逐詞查詢——實測會超出時限），workflow 以 `continue-on-error` 執行，失敗時上一版位元不變、主資料照常發布。

- **只做正面陳述（G3）**：openFDA 約三成現行 Rx 仿單缺 `openfda.*` 結構化欄位而比對不到，「未找到 BW」**絕不可**改寫成「無 BW／未列 BW」
- **成分比對是嚴格的**，與健保那套刻意寬鬆的 `ingredient_core()` 方向相反——不要互相沿用。酯類（PHOSPHATE、DECANOATE…）刻意不在剝除清單
- **改轉換清單、狀態語義或途徑對照表 → 升 `MATCH_RULES_VERSION`**，並同步 `app.js` 的 `US_LABEL_RULES_VERSION`（有 pytest 擋）
- **資料契約三處同步**：`us_label.py` `validate_result`／`validate_output`、`app.js` 與 `sw.js` 的 `isValidUsLabelEntry`／`isValidUsLabelData`（SW 不能 import，刻意各寫一份）。改契約先改 `tests/fixtures/us_label_contract.json`，三方都跑同一批反例；`US_LABEL_RULES_VERSION` 在 `app.js`、`sw.js` 各有一份，有 pytest 擋
- **「失敗＝上一版位元不變」有兩層**：`build_us_label.py` 先寫暫存檔、全部成功才替換；workflow 在仿單步驟非 success 時還原檔案（`tests/test_workflow.py` 釘住順序）。不要拿掉任一層
- Section 8 子段擷取：起點只看緊鄰前文（仿單原文常漏打右括號），終點從起點算括號深度。改規則後用真實 bulk 重跑，比對前後差異
- `us_label_data.json` 不含時間戳（否則每次建置都變、「無變動不 commit」失效）；建置時間記在 `data_version.json` 的 `usLabelGeneratedAt`

## 台灣仿單重點（GetDrugDoc；`docs/plan-tw-label.md`）

**目前停用**：`app.js` 的 `TW_LABEL_API` 為空字串時整塊不出現（localhost 例外，供 `node worker/dev.mjs` 驗收）。取得食藥署授權確認前不可填值、不可部署 Worker；上線步驟見規格 §4。

- **寧可不顯示**：看不懂的結構一律回狀態碼、改連官方仿單。不要為了「多顯示一點」放寬 `worker/src/richtext.js` 或前端 `TW_NODE_PARENTS`
- 節點樹契約兩處同步：`worker/src/richtext.js` 產生、`app.js` 的 `twAppend()` 驗證並建立 DOM。仿單文字不可經 `innerHTML`
- 小節沒有內文時，標題本身可能就是仿單文字；只有 `TEMPLATE_TITLES` 三個固定標題可標「未填載」
- 時效以 Worker 回傳的 `ttl`（剩餘秒數）為準，不用使用者電腦的時鐘

## 測試與 CI

```bash
python -m pytest tests/ -q      # ETL 邏輯（chapters / dates / decode / matching / retry_and_price / us_label / build_us_label / update_nhi_rules）
npm test                        # node --test：xss.spec.mjs（XSS 迴歸）＋ us_label.spec.mjs（仿單區塊、SW 驗證）
```

- 兩個 workflow：`Tests`（PR/push 觸發，唯讀）、`Build Drug Database`（排程建資料）
- Actions 一律 pin commit SHA，升級由 Dependabot 開 PR
- 本機可直接跑 `build_data.py`（已加 stdout UTF-8 reconfigure，**不必再設 `PYTHONUTF8`**）

## 搜尋行為的既定決策

- **預設搜尋範圍為「品名」**，非成分。成分檢索結果集顯著較大，預設成分會讓 ACETAMINOPHEN 這類常見成分的複方製劑稀釋掉品名查詢結果
- 成分建議在「品名」範圍下**仍會出現**，作為切換範圍的捷徑；點選後範圍鈕同步變更——**不靜默改動結果集**
- 搜尋索引在資料載入後建立一次，不要改成每次查詢重建
- **ATC 範圍**（`docs/plan-atc-search.md`）：開頭相符；ATC 只來自健保資料，非健保品項永遠搜不到（結果上方固定說明，不可拿掉）；健保只登載到上層的代碼**不列入**、只提示（列入即可能誤配同類別別的藥）；「全部」範圍刻意不併入 ATC。結果用分組摘要表呈現，因卡片上限 30 筆

## 院內清單與分享查詢（`docs/plan-formulary-share.md`）

- **院內徽章只認代碼完全相等**：健保代號（主）、許可證字號（輔；正規化只去空白與末尾一個「號」，不去「第」與前導零；無表頭時依內容辨識許可證欄）。分類 K1–K4 依每鍵「0／1／多張」依序判定，**任一鍵對到多張或雙鍵指向不同張一律 K3（不給徽章）**。不要改成名稱比對或前綴比對——方向與 `build_data.py` 的寬鬆成分比對相反，是刻意的（院內徽章是「是院內品項」的斷言，HIS 藥名多為簡稱）
- **只持久保存清單本身**（IndexedDB 單筆紀錄，只六個欄位）；對照、K 分類、摘要每次由「目前 `drugs_data.json`＋清單」推導。不要把對應筆數存起來（站上資料每週更新會不一致）
- 儲存以**交易 complete** 為成功；寫入成功後才換畫面。同一頁一次只一個清單操作（含啟動讀取），程式層也擋重入
- **分享入口是 POST `./share` → `sw.js` 303 轉址到 `./#q=`**，頁面只認 `#q=`。不要改回 GET：GET 會把分享文字放進網址，SW 不在時就進 GitHub Pages 紀錄（分享文字可能夾帶病患識別資訊）。`./share` 任何請求 SW 都不發網路請求、不寫快取
- 頁面讀到 `#q=` **立刻** `replaceState` 清除，不等資料載入；分享文字不寫入任何儲存或 console
- 分享查詢切到「全部」(`both`) 範圍、**不自動改寫關鍵字**（含劑量 0 筆時只提示）
- 發布分兩段：先 SW＋頁面，確認正式站 SW 為新版後才發布 manifest 的 `share_target`（避免舊 SW 過渡期外送）。`share_target` 須與 `tests/share-contract.mjs` 相同
- `formulary.js` 的 CSV／XLSX 解析移植自 oe-extension（MIT），檔頭授權聲明不可刪

## 樣式

字型 `Noto Sans TC`（僅此一種，無等寬字型）。CSP 的 `style-src` 已允許 `fonts.googleapis.com`、`font-src` 允許 `fonts.gstatic.com`，新增字型來源要同步改 CSP。

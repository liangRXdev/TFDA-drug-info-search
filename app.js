const DATA_URL = './drugs_data.json';
// 建置時間戳獨立成小檔：若寫在 drugs_data.json 內，該檔每次建置必然改變，
// CI 的「資料無變動則跳過 commit」會永遠失效
const VERSION_URL = './data_version.json';
// 美國處方藥仿單參考（docs/plan-us-label.md）：卡片區塊首次展開時才載入
const US_LABEL_URL = './us_label_data.json';
// 須與 us_label.py 的 MATCH_RULES_VERSION 相同；三方（主資料、仿單資料、前端）不一致即不可用
const US_LABEL_RULES_VERSION = 1;

const searchInput      = document.getElementById('searchInput');
const searchBtn        = document.getElementById('searchBtn');
const loading          = document.getElementById('loading');
const resultsSection   = document.getElementById('resultsSection');
const resultsContainer = document.getElementById('resultsContainer');
const resultsMeta      = document.getElementById('resultsMeta');
const errorMsg         = document.getElementById('errorMsg');
const initBanner       = document.getElementById('initBanner');
const dataBadge        = document.getElementById('dataBadge');
const filterBtns       = document.querySelectorAll('.filter-btn[data-filter]');
const scopeBtns        = document.querySelectorAll('.scope-btn');
const suggestBox       = document.getElementById('suggestBox');

let drugDatabase = [];
let drugChapters = {};          // drugs_data.json 的 chapters：章號 → { title, content, table? }
let drugsMeta    = {};          // drugs_data.json 的 _meta（含 usLabelRulesVersion）
let versionInfo  = null;        // data_version.json（含 usLabelGeneratedAt）
let currentFilter = 'nhi';      // 預設健保品項
let currentScope  = 'name';      // 搜尋範圍：name / ingredient / atc / both
let currentDosage = 'all';       // 劑型篩選
let lastResults   = null;        // 快取上次搜尋結果以便切換篩選即時生效
let lastKeyword   = '';          // 快取關鍵字供高亮使用

// 建立於資料載入後，供搜尋與 autosuggest 共用
let ingredientIndex = [];        // [{ name, count }]，依 count 遞減
let nameIndex       = [];        // [{ name, lower }]，相異品名（中英）

const showError = msg => { errorMsg.textContent = msg; errorMsg.classList.add('active'); };
const hideError = ()  => errorMsg.classList.remove('active');

// 院內清單（docs/plan-formulary-share.md）。formulary.js 載入失敗時 F 為 null，
// 院內功能整個隱藏，既有查詢照常運作（D13）
const F = window.TFDAFormulary || null;
const formularyPanel   = document.getElementById('formularyPanel');
const formularySummary = document.getElementById('formularySummary');
const formularyDetail  = document.getElementById('formularyDetail');
const formularyStatus  = document.getElementById('formularyStatus');
const formularyFile    = document.getElementById('formularyFile');
const formularyClear   = document.getElementById('formularyClear');
const onlyFormularyBox = document.getElementById('onlyFormulary');
const onlyFormularyWrap = document.getElementById('onlyFormularyWrap');
const onlyFormularyHint = document.getElementById('onlyFormularyHint');

let formularyRecord    = null;   // 儲存層讀回的清單（唯一持久化的東西）
let formularyMatch     = null;   // 由「站上資料＋清單」推導，不保存（D4）
let formularyBusy      = false;  // 同一頁一次只進行一個清單操作，含啟動讀取（D12）
let formularyLoadError = '';
const formularyStore = F ? F.createStore((() => { try { return window.indexedDB; } catch { return null; } })()) : null;

// ── Init ──────────────────────────────────────────────────────
async function initDatabase() {
    try {
        // 版本資訊取不到不應阻斷主資料載入，故獨立 catch
        const [resp, version] = await Promise.all([
            fetch(DATA_URL),
            fetch(VERSION_URL).then(r => r.ok ? r.json() : null).catch(() => null),
        ]);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = await resp.json();
        drugDatabase = Array.isArray(json) ? json : (json.data || []);

        const meta = json._meta || {};
        drugsMeta = meta;
        drugChapters = json.chapters || {};
        versionInfo = version;
        const total = (meta.totalRecords || drugDatabase.length).toLocaleString();
        const nhi   = (meta.nhiRecords || 0).toLocaleString();
        const date  = buildDateText(version && version.generatedAt);

        buildIndexes();

        searchInput.disabled = false;
        searchBtn.disabled = false;
        initBanner.style.display = 'none';
        dataBadge.textContent = `共 ${total} 筆 · 健保 ${nhi} · 更新 ${date}`;
        searchInput.focus();
        rebuildFormulary();
        runPendingShare();

    } catch (err) {
        pendingShare = null;   // 資料載入失敗：丟棄待執行的分享查詢，搜尋框文字保留
        console.error('資料庫載入失敗:', err);
        initBanner.innerHTML = '⚠️ 資料庫載入失敗，請確認 <code>drugs_data.json</code> 已上傳。';
        initBanner.style.background = '#fee2e2';
        initBanner.style.color = '#991b1b';
        dataBadge.textContent = '載入失敗';
    }
}

// ── Indexes（載入後建一次，供搜尋與 autosuggest 共用）──────────
function splitIngredients(raw) {
    // 資料格式：以 ;; 分隔，鹽類寫在括號內，例如
    // "CLAVULANATE (POTASSIUM);;AMOXICILLIN (AS TRIHYDATE)"
    return (raw || '').split(/[;；]+/).map(s => s.trim()).filter(Boolean);
}

function buildIndexes() {
    const ingCounts = new Map();
    const nameSet   = new Set();

    drugDatabase.forEach(d => {
        // 預先小寫化，避免每次搜尋重複轉換
        d._chLower  = (d.chName || '').toLowerCase();
        d._enLower  = (d.enName || '').toLowerCase();
        d._ingLower = (d.ingredients || '').toLowerCase();
        d._atcs     = drugAtcCodes(d);

        splitIngredients(d.ingredients).forEach(part => {
            // 去掉括號內的鹽類／型態，讓 suggest 收斂到主成分
            const base = part.replace(/\(.*?\)/g, '').trim().toUpperCase();
            if (base) ingCounts.set(base, (ingCounts.get(base) || 0) + 1);
        });

        if (d.chName) nameSet.add(d.chName);
        if (d.enName) nameSet.add(d.enName);
    });

    ingredientIndex = [...ingCounts.entries()]
        .map(([name, count]) => ({ name, lower: name.toLowerCase(), count }))
        .sort((a, b) => b.count - a.count);

    nameIndex = [...nameSet].map(name => ({ name, lower: name.toLowerCase() }));
}

// ── ATC 搜尋（docs/plan-atc-search.md）──────────────────────────
// ATC 碼只來自健保署資料（nhiAtcCode／nhiMatches[].atcCode），非健保品項沒有 ATC。
// 以「開頭相符」比對：C09 涵蓋整個 RAS 類、C09CA01 等同精確查詢。
// 合法長度只有 1／3／4／5／7 碼（WHO ATC 五個層級）
const ATC_PREFIX_RE = /^[A-Z](\d{2}([A-Z]([A-Z](\d{2})?)?)?)?$/;
const ATC_SUGGEST_MIN = 3;          // 1 碼（解剖大類）太容易與品名縮寫重疊，不主動提示
const ATC_FORMAT_HINT = 'ATC 格式例：C09、C09CA、C09CA01；查藥名請切換到品名或成分';
const ATC_COVERAGE_NOTE = 'ATC 碼來自健保署資料，僅涵蓋健保品項；非健保品項請改用成分搜尋';

let atcQuery   = '';     // 本次 ATC 搜尋的正規化代碼
let atcGroup   = null;   // 摘要表選定的 7 碼（null = 全部）
let atcPartial = [];     // ATC 只登載到比查詢更上層的品項（不列入結果，只提示）

// 全形轉半形（NFKC）、去空白、轉大寫：「 ｃ０９ｃａ 」→「C09CA」
function normalizeAtc(raw) {
    return String(raw || '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
}

function isAtcPrefix(code) {
    return ATC_PREFIX_RE.test(code);
}

// 同一許可證可對到多個健保代號、各有 ATC（實測 56 證不只一個）：全部納入比對
function drugAtcCodes(d) {
    const set = new Set();
    const add = c => { const v = normalizeAtc(c); if (v) set.add(v); };
    add(d.nhiAtcCode);
    (d.nhiMatches || []).forEach(m => add(m.atcCode));
    return [...set];
}

function atcMatches(d, q) {
    return d._atcs.some(a => a.startsWith(q));
}

// 健保只登載到上層（如 C09CA）、查詢較深（C09CA01）：可能是同類別的別的藥，不列入
function atcOnlyBroader(d, q) {
    return !atcMatches(d, q) && d._atcs.some(a => a.length < q.length && q.startsWith(a));
}

// 品項在摘要表歸到哪一個代碼：優先主要代號，其餘取字典序第一個，使分組計數加總等於總筆數
function atcGroupOf(d, q) {
    const primary = normalizeAtc(d.nhiAtcCode);
    if (primary.startsWith(q)) return primary;
    return d._atcs.filter(a => a.startsWith(q)).sort()[0];
}

// ── Scope buttons ─────────────────────────────────────────────
const SCOPE_PLACEHOLDER = {
    'name':       '請輸入藥品中文品名或英文品名（例如：Norvasc、脈優）',
    'ingredient': '請輸入成分英文名（例如：AMLODIPINE、METFORMIN）',
    'atc':        '請輸入 ATC 碼（例如：C09、C09CA、C09CA01）',
    'both':       '請輸入品名或成分（例如：脈優、AMLODIPINE）',
};

function setScope(scope) {
    scopeBtns.forEach(b => b.classList.toggle('active', b.dataset.scope === scope));
    currentScope = scope;
    searchInput.placeholder = SCOPE_PLACEHOLDER[scope];
}

scopeBtns.forEach(btn => {
    btn.addEventListener('click', () => {
        setScope(btn.dataset.scope);
        // 範圍改變會改變結果集本身，需重跑搜尋
        if (searchInput.value.trim()) searchDrugs();
    });
});

// ── Filter buttons ────────────────────────────────────────────
filterBtns.forEach(btn => {
    btn.addEventListener('click', () => {
        filterBtns.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentFilter = btn.dataset.filter;
        // 若已有搜尋結果，立即重渲染
        if (lastResults) {
            renderResults();
        }
    });
});

// ── Dosage filter（動態產生按鈕）────────────────────────────
const dosageRow = document.getElementById('dosageRow');

function buildDosageBtns(results) {
    // 收集結果中出現的所有劑型
    const counts = {};
    results.forEach(d => {
        // licenseType 有時是製劑種類而非劑型，故改從中文／英文品名的關鍵字萃取
        const dosages = extractDosage(d);
        dosages.forEach(ds => { counts[ds] = (counts[ds] || 0) + 1; });
    });

    // 清空並重建
    dosageRow.innerHTML = '<span class="dosage-label">💊 劑型：</span>';
    const allBtn = document.createElement('button');
    allBtn.className = 'dosage-btn active';
    allBtn.dataset.dosage = 'all';
    allBtn.textContent = `全部（${results.length}）`;
    dosageRow.appendChild(allBtn);

    Object.entries(counts)
        .sort((a, b) => b[1] - a[1])
        .forEach(([ds, cnt]) => {
            const btn = document.createElement('button');
            btn.className = 'dosage-btn';
            btn.dataset.dosage = ds;
            btn.textContent = `${ds}（${cnt}）`;
            dosageRow.appendChild(btn);
        });

    // 劑型按鈕事件
    dosageRow.querySelectorAll('.dosage-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            dosageRow.querySelectorAll('.dosage-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentDosage = btn.dataset.dosage;
            if (lastResults) renderResults();
        });
    });

    currentDosage = 'all';
    dosageRow.style.display = Object.keys(counts).length > 0 ? 'flex' : 'none';
}

function extractDosage(drug) {
    // 從中英文品名 + 許可證種類中偵測劑型關鍵字
    const text = ((drug.chName || '') + ' ' + (drug.enName || '') + ' ' + (drug.licenseType || '')).toUpperCase();
    const map = [
        ['注射劑', ['INJECTION', 'INJ', 'INFUSION', '注射']],
        ['口服錠', ['TABLET', 'TABLETS', ' TAB', 'FILM-COATED', 'F.C.', 'F.C.TAB', '錠']],
        ['膠囊',   ['CAPSULE', 'CAPSULES', 'CAP', '膠囊']],
        ['口服液', ['SOLUTION', 'SUSPENSION', 'SYRUP', 'ORAL', '液', '糖漿', '懸液']],
        ['外用製劑',['CREAM', 'OINTMENT', 'GEL', 'PATCH', 'LOTION', 'SPRAY', '乳膏', '軟膏', '貼片', '外用']],
        ['吸入劑', ['INHALER', 'INHALATION', '吸入']],
        ['粉劑',   ['POWDER', '粉劑', '凍晶']],
    ];
    const found = [];
    for (const [label, keywords] of map) {
        if (keywords.some(kw => text.includes(kw))) {
            found.push(label);
            break; // 一筆藥只歸一類
        }
    }
    return found.length ? found : ['其他'];
}

function applyDosage(arr) {
    if (currentDosage === 'all') return arr;
    return arr.filter(d => extractDosage(d).includes(currentDosage));
}

// ── Search ────────────────────────────────────────────────────
// opts.fromShare：分享／深連結觸發；0 筆且含數字時提示可只留藥名，但不自動重查（不改寫關鍵字）
function searchDrugs(opts = {}) {
    hideError();
    const keyword = searchInput.value.trim();
    if (!keyword) { showError('請輸入藥品名稱'); return; }
    if (drugDatabase.length === 0) { showError('資料庫尚未載入'); return; }

    // ATC 範圍：格式不合就不搜尋——「losartan」在 ATC 範圍下 0 筆，會被誤讀成「沒有這類藥」
    const atc = currentScope === 'atc' ? normalizeAtc(keyword) : '';
    if (currentScope === 'atc' && !isAtcPrefix(atc)) {
        showError(ATC_FORMAT_HINT);
        lastResults = null;
        resultsSection.classList.remove('active');
        return;
    }

    loading.classList.add('active');
    resultsSection.classList.remove('active');
    searchBtn.disabled = true;

    setTimeout(() => {
        if (currentScope === 'atc') {
            atcQuery   = atc;
            atcGroup   = null;
            lastKeyword = '';     // 卡片的品名／成分高亮與 ATC 無關
            lastResults = drugDatabase.filter(d => atcMatches(d, atc));
            atcPartial  = drugDatabase.filter(d => atcOnlyBroader(d, atc));
            buildDosageBtns(lastResults);
            loading.classList.remove('active');
            searchBtn.disabled = false;
            renderResults();
            return;
        }

        const lower = keyword.toLowerCase();
        lastKeyword = keyword;   // 供高亮使用

        const matchName = d => d._chLower.includes(lower) || d._enLower.includes(lower);
        // 直接比對原始成分字串：AMOXICILLIN 亦可命中 "AMOXICILLIN (AS TRIHYDATE)"
        const matchIng  = d => d._ingLower.includes(lower);
        const predicate = {
            'name':       matchName,
            'ingredient': matchIng,
            'both':       d => matchName(d) || matchIng(d),
        }[currentScope];

        lastResults = drugDatabase.filter(predicate);
        buildDosageBtns(lastResults);  // 動態產生劑型按鈕
        loading.classList.remove('active');
        searchBtn.disabled = false;
        const shown = renderResults();
        if (opts.fromShare && shown === 0 && /\d/.test(keyword)) {
            showError('查無結果：分享的文字含數字（如劑量），可只留藥名再搜尋一次');
        }
    }, 50);
}

// 「限院內」：卡片須有至少一個 K1／K2 品項（代碼對上）。名稱比對的候選不算
function onlyFormularyActive() {
    return !!(F && formularyMatch && onlyFormularyBox && onlyFormularyBox.checked && !onlyFormularyBox.disabled);
}

function applyFormularyOnly(arr) {
    if (!onlyFormularyActive()) return arr;
    return arr.filter(d => formularyMatch.byLicense.has(d.licenseNumber));
}

// ── Apply filter ──────────────────────────────────────────────
function applyFilter(arr) {
    switch (currentFilter) {
        case 'nhi':     return arr.filter(d => d.isNhi);
        case 'non-nhi': return arr.filter(d => !d.isNhi && !d.isRawMaterial);
        case 'raw':     return arr.filter(d => d.isRawMaterial);
        case 'all':     return arr;
        default:        return arr;
    }
}

// ── Render ────────────────────────────────────────────────────
// 回傳符合筆數（截斷 30 筆之前）
function renderResults() {
    if (!lastResults) return 0;

    const isAtc = currentScope === 'atc';
    const base = applyDosage(applyFilter(lastResults));
    // 篩選改變後原選的代碼可能已無品項：回到全部，避免誤顯示「查無」。
    // 以套用「限院內」之前的集合判斷：限院內造成 0 筆時不可清掉子群，否則取消後無聲擴大結果
    if (isAtc && atcGroup && !base.some(d => atcGroupOf(d, atcQuery) === atcGroup)) atcGroup = null;
    const all = applyFormularyOnly(base);
    const onlyInHouse = onlyFormularyActive();
    // 未對應院內品項：不受篩選範圍、劑型、限院內影響；ATC 範圍不顯示
    const unmatchedHtml = isAtc ? '' : buildFormularyUnmatched(lastKeyword);
    // ATC 範圍：摘要表永遠以「目前篩選後的全部結果」計數，點選某列才縮小下方卡片
    const filtered = isAtc && atcGroup ? all.filter(d => atcGroupOf(d, atcQuery) === atcGroup) : all;

    // 排序：健保品項在前，原料藥在後；ATC 範圍再依代碼排，同一成分的卡片相鄰
    filtered.sort((a, b) => {
        if (a.isNhi !== b.isNhi) return b.isNhi - a.isNhi;
        if (a.isRawMaterial !== b.isRawMaterial) return a.isRawMaterial - b.isRawMaterial;
        if (isAtc) return atcGroupOf(a, atcQuery).localeCompare(atcGroupOf(b, atcQuery));
        return 0;
    });

    const limited = filtered.slice(0, 30);
    const atcPanel = isAtc ? buildAtcPanel(all) : '';

    if (limited.length === 0 && onlyInHouse) {
        resultsContainer.innerHTML = `${atcPanel}
            <div class="no-results formulary-empty">
                <div style="font-size:2.5rem;margin-bottom:.75rem">🏥</div>
                <h3 style="margin-bottom:.5rem">院內清單中未對應到符合品項，不代表院內無此藥</h3>
                <p style="color:var(--text-secondary);margin-bottom:.75rem">院內清單可能過期，或該品項的健保代號／許可證字號對不上；請看下方「未對應」區塊或取消限院內。</p>
                <button type="button" class="link-btn link-btn-outline formulary-cancel">取消「限院內」</button>
            </div>${unmatchedHtml}`;
        resultsMeta.textContent = '';
    } else if (limited.length === 0 && isAtc) {
        resultsContainer.innerHTML = `${atcPanel}
            <div class="no-results">
                <div style="font-size:2.5rem;margin-bottom:.75rem">🏷️</div>
                <h3 style="margin-bottom:.5rem">查無 ATC ${escapeHtml(atcQuery)} 的健保品項</h3>
                <p style="color:var(--text-secondary)">${ATC_COVERAGE_NOTE}</p>
            </div>`;
        resultsMeta.textContent = '';
    } else if (limited.length === 0) {
        resultsContainer.innerHTML = `
            <div class="no-results">
                <div style="font-size:2.5rem;margin-bottom:.75rem">🔍</div>
                <h3 style="margin-bottom:.5rem">符合條件的藥品為 0 筆</h3>
                <p style="color:var(--text-secondary)">試試切換上方篩選條件，或調整關鍵字</p>
            </div>${unmatchedHtml}`;
        resultsMeta.textContent = '';
    } else {
        const filterLabel = {
            'nhi':'健保品項', 'all':'全部藥品', 'non-nhi':'未納健保', 'raw':'原料藥'
        }[currentFilter];
        const dosageLabel = currentDosage !== 'all' ? ` · 劑型：<strong>${currentDosage}</strong>` : '';
        const scopeLabel = { 'name':'品名', 'ingredient':'成分', 'atc':'ATC', 'both':'品名＋成分' }[currentScope];
        const atcLabel = isAtc
            ? ` · ATC：<strong>${escapeHtml(atcGroup || atcQuery)}</strong>`
            : '';
        const tooMany = filtered.length > 30
            ? (isAtc ? '（顯示前 30 筆，可點上方摘要表縮小到單一成分）' : '（顯示前 30 筆，請使用更精確的關鍵字）')
            : '';
        const inHouseLabel = onlyInHouse ? ' · <strong>限院內</strong>' : '';
        resultsMeta.innerHTML = `
            搜尋範圍：<strong>${scopeLabel}</strong>${atcLabel} ·
            篩選範圍：<strong>${filterLabel}</strong>${dosageLabel}${inHouseLabel} ·
            符合 ${filtered.length.toLocaleString()} 筆
            ${tooMany}
        `;
        resultsContainer.innerHTML = atcPanel + limited.map(d => buildCard(d, lastKeyword)).join('') + unmatchedHtml;
    }
    resultsSection.classList.add('active');
    return filtered.length;
}

// 摘要表的成分欄：去鹽類括號、複方以 + 連接。括號可能巢狀
//（實測「TAK-491 (AZILSARTAN MEDOXOMIL (AS POTASSIUM SALT))」），由內往外逐層移除
function stripParens(s) {
    let prev;
    do { prev = s; s = s.replace(/\([^()]*\)/g, ''); } while (s !== prev);
    return s.replace(/\s+/g, ' ').trim();
}

function ingredientLabel(d) {
    return splitIngredients(d.ingredients)
        .map(p => stripParens(p).toUpperCase())
        .filter(Boolean).join(' + ');
}

// ATC 範圍結果上方：固定的涵蓋範圍說明、上層代碼提示、依代碼分組的摘要表
function buildAtcPanel(all) {
    const partial = applyDosage(applyFilter(atcPartial));
    const broader = [...new Set(partial.flatMap(d => d._atcs.filter(a => atcQuery.startsWith(a))))].sort();
    const partialNote = partial.length
        ? `<p class="atc-note atc-note-warn">另有 ${partial.length.toLocaleString()} 筆的健保 ATC 只登載到
             ${broader.map(c => `<strong>${escapeHtml(c)}</strong>`).join('、')}，可能不是 ${escapeHtml(atcQuery)}，未列入；可改搜該代碼查看。</p>`
        : '';

    // 每個品項歸到一個代碼（atcGroupOf），各列計數加總等於目前篩選後的總筆數
    const groups = new Map();
    all.forEach(d => {
        const code = atcGroupOf(d, atcQuery);
        const g = groups.get(code) || { count: 0, labels: new Map() };
        g.count++;
        const label = ingredientLabel(d);
        if (label) g.labels.set(label, (g.labels.get(label) || 0) + 1);
        groups.set(code, g);
    });
    const rows = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([code, g]) => {
        // 同一代碼可能有不同成分寫法：取最常見者
        const label = [...g.labels.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '—';
        const active = code === atcGroup;
        return `<tr>
            <td><button type="button" class="atc-row${active ? ' active' : ''}" data-atc="${escapeHtml(code)}"
                 aria-pressed="${active}">${escapeHtml(code)}</button></td>
            <td>${escapeHtml(label)}</td>
            <td class="atc-count">${g.count.toLocaleString()}</td>
        </tr>`;
    }).join('');

    const table = groups.size ? `
        <div class="atc-summary">
            <div class="atc-summary-head">
                <span>依 ATC 分組（共 ${groups.size} 個代碼、${all.length.toLocaleString()} 筆；點代碼只看該組）</span>
                ${atcGroup ? '<button type="button" class="atc-row atc-clear" data-atc="">顯示全部</button>' : ''}
            </div>
            <div class="atc-table-wrap">
                <table class="atc-table">
                    <thead><tr><th>ATC</th><th>成分</th><th>品項</th></tr></thead>
                    <tbody>${rows}</tbody>
                </table>
            </div>
        </div>` : '';
    return `<p class="atc-note">${ATC_COVERAGE_NOTE}</p>${partialNote}${table}`;
}

// ── Card Builder ──────────────────────────────────────────────
// inHouseByNhi：Map(健保代號 → [院內品項])，只含 K1；有值時加「院內代碼」欄（K2 不標任何列）
function buildNhiCodesTable(matches, inHouseByNhi = null) {
    if (!matches || !matches.length) return '';
    const borderColor = 'var(--amber-border)';
    const textColor   = 'var(--amber-text)';
    const hasPrice = matches.some(m => m.price);
    const hasAtc   = matches.some(m => m.atcCode);
    const hasInHouse = !!(inHouseByNhi && inHouseByNhi.size);
    const inHouseCell = code => {
        const items = (F && inHouseByNhi && inHouseByNhi.get(F.normalizeNhiCode(code))) || [];
        if (!items.length) return '<td class="formulary-cell">—</td>';
        const codes = [...new Set(items.map(i => i.code).filter(Boolean))];
        return `<td class="formulary-cell"><span class="formulary-row-mark">🏥</span> ${codes.length
            ? codes.map(c => `<span class="formulary-code">${escapeHtml(c)}</span>`).join('、')
            : '院內品項（無代碼）'}</td>`;
    };
    const rows = matches.map(m => {
        const histUrl = priceHistoryUrl(m.code);
        return `
        <tr data-nhi-code="${escapeHtml(m.code)}">
            <td style="font-weight:600;font-family:monospace;white-space:nowrap;">
                ${escapeHtml(m.code)}
                <button type="button" class="copy-mini" data-code="${escapeHtml(m.code)}" title="複製代號">📋</button>
            </td>
            ${hasInHouse ? inHouseCell(m.code) : ''}
            <td style="font-size:.8rem;">${escapeHtml(m.enName || m.chName || '')}</td>
            ${hasPrice ? `<td class="price-cell" style="color:${textColor};">${m.price ? escapeHtml(m.price) + ' 元' : '—'}</td>` : ''}
            ${hasAtc   ? `<td>${m.atcCode ? `<span class="atc-badge">${escapeHtml(m.atcCode)}</span>` : '—'}</td>` : ''}
            <td style="font-size:.78rem;color:${textColor};">${m.chapter ? escapeHtml(m.chapter) : '—'}</td>
            <td style="white-space:nowrap;">${histUrl
                ? `<a href="${escapeHtml(histUrl)}" target="_blank" rel="noopener noreferrer" class="inline-link price-hist-link"
                     aria-label="查看 ${escapeHtml(m.code)} 的健保藥價歷史">查看 ↗</a>`
                : '—'}</td>
        </tr>`;
    }).join('');
    return `
        <div class="nhi-table-wrap">
        <table class="nhi-codes-table" style="border-color:${borderColor};">
            <thead><tr>
                <th>健保代號</th>${hasInHouse ? '<th>院內代碼</th>' : ''}<th>品名</th>
                ${hasPrice ? '<th>支付價</th>' : ''}
                ${hasAtc   ? '<th>ATC</th>' : ''}
                <th>章節</th>
                <th title="健保支付價的完整歷史（另一個網站：NHI-drug-price-history）">健保藥價歷史</th>
            </tr></thead>
            <tbody>${rows}</tbody>
        </table>
        </div>`;
}

function highlight(text, keyword) {
    if (!keyword || !text) return escapeHtml(text || '');
    // 先 escape，再高亮（不二次 escape）
    const escaped = escapeHtml(text);
    const escapedKw = escapeHtml(keyword);
    const re = new RegExp(escapedKw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    return escaped.replace(re, m => `<span class="hl">${m}</span>`);
}

// ── 院內清單：卡片標示、未對應區塊 ───────────────────────────
// 卡片徽章的院內碼＝該許可證所有 K1／K2 品項的院內碼；K2 的碼註明「以許可證字號對應」。
// 院內碼為空的品項仍使卡片顯示「院內品項」，只是不帶代碼
function formularyCardInfo(drug) {
    const none = { badge: '', inHouseByNhi: null };
    if (!F || !formularyMatch) return none;
    const entry = formularyMatch.byLicense.get(drug.licenseNumber);
    if (!entry) {
        return F.nameCandidates(formularyMatch, drug).length
            ? { badge: '<span class="badge badge-formulary-maybe">❔ 可能為院內品項（名稱比對，未驗證）</span>', inHouseByNhi: null }
            : none;
    }
    const kindOf = new Map();       // 院內碼 → 'K1' | 'K2'（同碼有 K1 即算 K1）
    let k2NoCode = false;
    entry.items.forEach(({ item, kind }) => {
        if (!item.code) { if (kind === 'K2') k2NoCode = true; return; }
        kindOf.set(item.code, kindOf.get(item.code) === 'K1' || kind === 'K1' ? 'K1' : 'K2');
    });
    const codes = [...kindOf].map(([c, k]) =>
        `<span class="formulary-code" data-via="${k === 'K2' ? 'license' : 'nhi'}">${escapeHtml(c)}</span>${k === 'K2' ? '（以許可證字號對應）' : ''}`);
    let text = codes.length ? ` · 院內代碼 ${codes.join('、')}` : '';
    if (k2NoCode) text += ' · 以許可證字號對應';
    return { badge: `<span class="badge badge-formulary">🏥 院內品項${text}</span>`, inHouseByNhi: entry.byNhi };
}

function buildFormularyUnmatched(keyword) {
    if (!F || !formularyMatch) return '';
    const { total, list } = F.unmatchedHits(formularyMatch, keyword);
    if (!total) return '';
    const rows = list.map(({ item, kind }) => `
        <tr data-kind="${kind}">
            <td class="formulary-code">${escapeHtml(item.code || '—')}</td>
            <td>${escapeHtml(item.name || item.enName)}${item.name && item.enName ? `<div class="formulary-sub">${escapeHtml(item.enName)}</div>` : ''}</td>
            <td>${escapeHtml(item.ingredient || '—')}</td>
            <td>${kind === 'K3' ? '<span class="formulary-conflict">⚠ 代碼衝突</span>' : '找不到對應'}</td>
        </tr>`).join('');
    const more = total > list.length ? `，列出前 ${list.length} 筆` : '';
    return `
        <section class="formulary-unmatched" aria-label="院內清單有、但未對應到許可證">
            <div class="formulary-unmatched-head">🏥 院內清單有、但未對應到許可證（${total} 筆${more}）</div>
            <p class="formulary-unmatched-note">這些院內品項的健保代號或許可證字號在本站找不到、或互相衝突，因此沒有標在上方卡片。此區只依院內藥名、英文名、成分比對關鍵字，<strong>不受篩選範圍、劑型、限院內影響</strong>。</p>
            <div class="formulary-table-wrap">
            <table class="formulary-table">
                <thead><tr><th>院內代碼</th><th>院內藥名</th><th>成分</th><th>狀態</th></tr></thead>
                <tbody>${rows}</tbody>
            </table>
            </div>
        </section>`;
}

function buildCard(drug, keyword = '') {
    const cardClass = drug.isNhi ? 'is-nhi' : (drug.isRawMaterial ? 'is-raw' : '');
    const inHouse = formularyCardInfo(drug);

    // Badges
    let badges = '';
    if (drug.isNhi) badges += '<span class="badge badge-nhi">💊 健保品項</span>';
    if (drug.isRawMaterial) badges += '<span class="badge badge-raw">⚗ 原料藥</span>';
    badges += inHouse.badge;

    // Ingredients
    const pills = (drug.ingredients || '')
        .split(/[;；]/).map(s => s.trim()).filter(Boolean)
        .map(s => `<span class="ingredient-pill">${highlight(s, keyword)}</span>`)
        .join('') || '<span style="color:var(--text-secondary)">無資料</span>';

    // 仿單按鈕：優先用食藥署新版電子仿單平台（穩定）
    const fdaPkgUrl = safeUrl(drug.fdaPackageUrl);
    const fdaPkgBtn = fdaPkgUrl ? `
        <a href="${escapeHtml(fdaPkgUrl)}" target="_blank" rel="noopener noreferrer" class="link-btn link-btn-primary">
            📄 電子仿單（新版）
        </a>` : '';

    // API 39 連結：拆「;」串接 → 依 URL 路徑分類（見 classifyPackageLink），部分 404
    // 未通過白名單（null）或 exportpdf 即不渲染，不留下可點擊的壞連結
    const pkgLinks = splitLinks(drug.packageLinks)
        .map(classifyPackageLink)
        .filter(l => l && l.kind !== 'export');
    const hrefsOf = kind => pkgLinks.filter(l => l.kind === kind).map(l => l.href);
    const oldPkgBtns =
        linkButtons(hrefsOf('insert'), '📃', 'PDF 仿單', Infinity) +   // 仿單最多 6 份，逐一列出
        linkButtons(hrefsOf('label'),  '📃', '外盒/標籤') +
        linkButtons(hrefsOf('other'),  '📃', '其他連結');

    // 用法用量（許可證登載）：只顯示有實質內容者
    const usageSection = isPlaceholderUsage(drug.usage) ? '' : `
        <div class="info-section">
            <div class="info-label">📝 用法用量（許可證登載，以仿單為準）</div>
            <div class="info-content">${escapeHtml(drug.usage.trim())}</div>
        </div>`;

    const pkgBtns = fdaPkgBtn + oldPkgBtns;

    // 外觀按鈕
    const imgBtns = linkButtons(splitLinks(drug.imageLinks).map(safeUrl).filter(Boolean), '🖼️', '外觀圖');

    // 健保查詢按鈕（如果有匹配紀錄）
    const nhiQueryUrl = 'https://info.nhi.gov.tw/INAE3000/INAE3000S01';
    // 健保區塊
    let nhiSection = '';
    const matches = drug.nhiMatches || [];

    // 圖檔區塊已整合至下方按鈕列，此處不重複顯示
    const imageSection = '';

    const nhiBtn = matches.length ? `
        <a href="${nhiQueryUrl}" target="_blank" rel="noopener" class="link-btn link-btn-amber">
            🔗 開啟健保查詢頁
        </a>` : '';

    const atcBadge = drug.nhiAtcCode
        ? `<span class="atc-badge" style="margin-left:.5rem;">${escapeHtml(drug.nhiAtcCode)}</span>`
        : '';

    const chapterLinks = (drug.nhiChapterLink || '')
        .split(',').map(s => safeUrl(s.trim())).filter(Boolean);
    const chapters = chapterEntries(drug);

    if (chapters.length || chapterLinks.length) {
        // 有列給付規定章節
        const absent = chapters.filter(d => d.absent);
        const shown = chapters.filter(d => !d.absent);
        const detailsHtml = shown.map(d => `
            <details class="chapter-details" open>
                <summary><strong>${escapeHtml(d.chapter)}</strong> ${escapeHtml(d.title || '')}</summary>
                ${d.matched ? `<div class="info-content">⚠ 本站未解析到 ${escapeHtml(d.chapter)} 章節全文，以下為上層 ${escapeHtml(d.matched)} 的內容；請核對原文。${chapterSourceLink(d.chapter, chapterLinks)}</div>` : ''}
                ${isChapterTruncated(d) ? `<div class="rules-version-note rules-version-stale">⚠ ${escapeHtml(d.matched || d.chapter)} 章內容不完整：後段條文未顯示，可能含給付條件、事前審查或用量限制，請查閱章節 PDF。</div>` : ''}
                ${d.corrupt ? `<div class="rules-version-note rules-version-stale">⚠ 本站資料缺少此章條文（資料異常），請重新整理頁面；仍未顯示時請查閱健保署原文。${chapterSourceLink(d.matched || d.chapter, chapterLinks)}</div>` : ''}
                ${d.table ? `<div class="rules-version-note rules-version-stale">⚠ 本章含多欄表格，欄位可能錯位，請以章節 PDF 為準。</div>` : ''}
                ${pendingEffectiveNote(d.content)}
                <pre class="chapter-content">${escapeHtml(d.content || '')}</pre>
                ${isLongChapter(d) ? '<button type="button" class="chapter-expand" aria-expanded="false">展開全文</button>' : ''}
            </details>
        `).join('');

        const versionNote = shown.some(d => !d.corrupt)
            ? rulesVersionNote(drugsMeta.nhiRulesVersion) : '';

        const chapterLinkBtns = !chapterLinks.length ? RULES_PAGE_LINK : chapterLinks.map((url, i) =>
            `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="inline-link">📑 章節 PDF${chapterLinks.length > 1 ? ' '+(i+1) : ''}</a>`
        ).join(' ');
        const chapterLine = `<div class="info-content">
                 給付規定章節：<strong>${escapeHtml(chapters.length ? drug.nhiChapter : '來源未列章號，請查閱原文')}</strong>
                 ${chapterLinkBtns}
               </div>`;

        nhiSection = `
            <div class="nhi-section">
                <div class="info-label">💰 健保給付規定${atcBadge}</div>
                ${chapterLine}
                ${absentChaptersNote(absent, shown, chapterLinks)}
                ${detailsHtml}
                ${versionNote}
                ${buildNhiCodesTable(matches, inHouse.inHouseByNhi)}
            </div>`;
    } else if (drug.isNhi && matches.length) {
        // 章節欄空白不代表沒有給付條件：通則仍適用。只陳述來源未列章節，不推論限制有無（issue #41）
        nhiSection = `
            <div class="nhi-section nhi-section-neutral">
                <div class="info-label">💊 健保收載品項（未列給付規定章節）${atcBadge}</div>
                <div class="info-content">仍須核對健保給付通則及相關申報條件。${RULES_PAGE_LINK}</div>
                ${buildNhiCodesTable(matches, inHouse.inHouseByNhi)}
            </div>`;
    }

    return `
<div class="drug-card ${cardClass}">
    <div class="drug-header">
        <div class="drug-name-row">
            <div style="flex:1;min-width:200px;">
                <div class="drug-name-ch">${highlight(drug.chName || '無中文品名', keyword)}</div>
                <div class="drug-name-en">${highlight(drug.enName || '無英文品名', keyword)}</div>
            </div>
            <div style="display:flex;gap:.4rem;flex-wrap:wrap;align-items:center;">
                ${badges}
                <span class="drug-chevron">▼</span>
            </div>
        </div>
    </div>

    <div class="drug-body">
        <span class="badge-license" style="display:inline-block;margin-bottom:1rem;">📋 ${escapeHtml(drug.licenseNumber)}${drug.licenseType ? ' · '+escapeHtml(drug.licenseType) : ''}</span>

        <div class="info-section">
            <div class="info-label">💊 適應症</div>
            <div class="info-content">${escapeHtml(drug.indication || '無資料')}</div>
        </div>
        ${usageSection}

        <div class="info-section">
            <div class="info-label">🧪 主要成分</div>
            <div class="ingredients-wrap">${pills}</div>
        </div>

        ${nhiSection}
        ${buildTwLabelSection(drug)}
        ${buildUsLabelSection(drug)}
        ${imageSection}

        <div class="links-row">
            ${pkgBtns}
            ${imgBtns}
            ${nhiBtn}
            <div class="link-helper-tip">💡 建議優先使用「電子仿單（新版）」；健保查詢請先複製代號再貼到查詢頁</div>
        </div>
    </div>
</div>`;
}

// ── 卡片互動：事件委派 ────────────────────────────────────────
// 原本用 inline onclick 並把資料值插進 JavaScript source（onclick="fn('CODE')"）。
// escapeAttr() 不跳脫單引號與反斜線，遭污染的值可跳出字串形成 DOM XSS。
// 改為 data attribute + 委派：資料值永遠只當作資料，不進入可執行語境，
// 同時移除 inline handler 以便啟用 CSP。
resultsContainer.addEventListener('click', e => {
    if (e.target.closest('.formulary-cancel')) {
        // 只取消「限院內」；關鍵字、範圍、篩選、劑型、ATC 子群都不動
        onlyFormularyBox.checked = false;
        renderResults();
        return;
    }
    const copyBtn = e.target.closest('.copy-mini');
    if (copyBtn) {
        copyNhiCode(copyBtn.dataset.code || '', copyBtn);
        return;
    }
    const expandBtn = e.target.closest('.chapter-expand');
    if (expandBtn) {
        toggleChapter(expandBtn);
        return;
    }
    const atcRow = e.target.closest('.atc-row');
    if (atcRow) {
        // 再點一次已選的代碼 = 取消；「顯示全部」的 data-atc 為空字串
        const code = atcRow.dataset.atc || null;
        atcGroup = code === atcGroup ? null : code;
        renderResults();
        return;
    }
    const twBox = e.target.closest('.tw-label');
    if (twBox) {
        const jump = e.target.closest('.tw-label-jump');
        if (jump) twBox.querySelector(`[data-tw-section="${jump.dataset.twJump}"]`).scrollIntoView({ block: 'start' });
        else if (e.target.closest('.tw-label-summary, .tw-label-retry')) loadTwLabelInto(twBox);
        return;
    }
    const usSummary = e.target.closest('.us-label-summary');
    if (usSummary) {
        // <details> 的展開由瀏覽器預設行為處理；這裡只負責首次載入內容
        loadUsLabelInto(usSummary.closest('.us-label'));
        return;
    }
    const header = e.target.closest('.drug-header');
    if (header) toggleCard(header);
});

// ── 給付規定全文的版本標示（2026-11-11）────────────────────────
// 章節全文來自人工更新的 PDF，可能落後健保署現行版本；藥師須看得出全文是哪一版。
// 須與 build_data.py 的 NHI_RULES_STALE_DAYS 同值（有 pytest 擋）。
const NHI_RULES_STALE_DAYS = 45;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// ISO 日期 → { roc: '115.10.22', age: 天數 }；格式錯或日期不存在回 null
function rulesVersionInfo(iso, now = new Date()) {
    const m = ISO_DATE_RE.exec(typeof iso === 'string' ? iso : '');
    if (!m) return null;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const t = Date.UTC(y, mo - 1, d);
    const back = new Date(t);
    if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
    // 以使用者當地日曆日相減，避免時區讓天數差一天
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    return { roc: `${y - 1911}.${mo}.${d}`, age: Math.floor((today - t) / 86400000) };
}

// data_version.json 的時間由 runner 寫入，是沒有標時區的 UTC；直接 new Date() 會被當成當地時間，
// 台灣清晨完成的建置會顯示成前一天。一律以台灣日期呈現；格式不明回 null。
function twBuildDate(iso) {
    if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso)) return null;
    const t = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : iso + 'Z');
    if (Number.isNaN(t)) return null;
    const d = new Date(t + 8 * 3600000);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

function buildDateText(iso) {
    const b = twBuildDate(iso);
    return b ? `${b.y}/${b.m}/${b.d}` : '未知';
}

// 三種日期意義不同，並列說明（issue #36）：條文版本日＝健保署 PDF 的版本；
// 資料建置日＝本站資料最近一次更新；條款生效日＝條文內逐條標示
function rulesVersionNote(iso, now = new Date(), builtAt = versionInfo && versionInfo.generatedAt) {
    const info = rulesVersionInfo(iso, now);
    const stale = !info || info.age > NHI_RULES_STALE_DAYS;
    const lead = !info
        ? '⚠ 以上給付規定全文的版本不明，可能不是現行規定；請以章節 PDF 為準。'
        : stale
            ? `⚠ 以上全文擷取自健保署完整給付規定 ${escapeHtml(info.roc)} 版，本站已 ${info.age} 天未更新，可能不是現行規定；請以章節 PDF 為準。`
            : `以上全文擷取自健保署完整給付規定 ${escapeHtml(info.roc)} 版；請以章節 PDF 為準。`;
    const built = twBuildDate(builtAt);
    return `<div class="rules-version-note${stale ? ' rules-version-stale' : ''}">${lead}${RULES_PAGE_LINK}
        <dl class="rules-dates">
            <div><dt>條文版本日</dt><dd>${info ? escapeHtml(info.roc) : '不明'}（健保署公布的版本）</dd></div>
            <div><dt>資料建置日</dt><dd>${built ? `${built.y - 1911}.${built.m}.${built.d}` : '未知'}（本站資料最近一次更新）</dd></div>
            <div><dt>條款生效日</dt><dd>見條文內括號日期，如 (115/12/1)，各條款不同</dd></div>
        </dl>
    </div>`;
}

// 條文內標示、今日尚未生效的條款日期（如 116/1/1），由近到遠。健保署會提前公布整合後的新版全文，
// 未生效的修訂已寫在條文裡，藥師須看得出來。只認「括號內全是日期」的標示：條文另有
// 「於114/5/1前已使用…」這類期限，以及 184/55/22 mcg 這類劑量，都不是生效日。
function pendingEffectiveDates(content, now = new Date()) {
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const found = new Map();
    for (const [, group] of String(content || '').matchAll(/[（(]([\d/、,，\s]+)[)）]/g)) {
        // 不用後行斷言（?<!）：iOS Safari 16.4 之前不支援，會使整支 app.js 無法載入
        for (const text of group.split(/[、,，\s]+/)) {
            const parts = /^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/.exec(text);
            if (!parts) continue;
            const [, y, m, d] = parts;
            const t = Date.UTC(Number(y) + 1911, m - 1, Number(d));
            const back = new Date(t);
            if (back.getUTCMonth() === m - 1 && back.getUTCDate() === Number(d) && t > today) found.set(t, text);
        }
    }
    return [...found].sort((x, y) => x[0] - y[0]).map(x => x[1]);
}

function pendingEffectiveNote(content) {
    const dates = pendingEffectiveDates(content);
    if (!dates.length) return '';
    return `<div class="rules-version-note rules-version-stale">⚠ 本章含尚未生效的修訂：標示 ${escapeHtml(dates.join('、'))} 者自該日起生效，生效前請核對修訂前規定。</div>`;
}

// ── 章節條文（issue #37）──────────────────────────────────────
// 條文集中存在 drugChapters，品項只記章號。舊資料檔（SW 先回快取，改版後首次開啟必然遇到）
// 把條文直接放在品項裡，且最多 3,000 字，沿用原樣並保留截斷警示。
const LEGACY_CHAPTER_LIMIT = 3000;

// 沒有條文有兩種，不可混為一談（issue #41）：
//   absent  ＝建置時已知來源缺章（missing: true），或資料檔對該來源章號沒有任何紀錄
//   corrupt ＝資料檔說有條文、實際卻對不到或是空的，屬資料異常
// 兩者都要明講，不可顯示空白讓人以為沒有給付限制。
function resolveChapter(d) {
    if (d.missing === true) return { chapter: d.chapter, absent: true };
    const legacy = 'content' in d;
    const num = d.matched || d.chapter;
    const ch = legacy ? d : (Object.hasOwn(drugChapters, num) ? drugChapters[num] : null);
    const hasText = !!ch && typeof ch.content === 'string' && ch.content.trim() !== '';
    return { ...ch, ...d, ...(legacy && { legacy }), ...(!hasText && { corrupt: true }) };
}

// 須與 build_data.py 的 split_chapter_numbers() 同規則（tests/fixtures/chapter_status.json 兩邊都跑）
function splitChapterNumbers(raw) {
    const nums = String(raw || '').split(/[,;，；]/).map(s => s.trim().replace(/\.+$/, '').trim());
    return [...new Set(nums.filter(Boolean))];
}

// 依來源章號順序列出每章的狀態。舊資料檔（含 SW 快取）遇到查無條文的章號會直接略過，
// 故以 nhiChapter 補回；資料檔有、來源欄沒有的章節也照樣顯示，不丟棄。
function chapterEntries(drug) {
    const details = drug.chapterDetails || [];
    const byNum = new Map(details.map(d => [d.chapter, d]));
    const nums = splitChapterNumbers(drug.nhiChapter);
    return [
        ...nums.map(n => byNum.get(n) || { chapter: n, missing: true }),
        ...details.filter(d => !nums.includes(d.chapter)),
    ].map(resolveChapter);
}

// 健保署完整給付規定（含通則）頁；寫死的官方網址，不是上游資料
const RULES_PAGE_LINK = '<a href="https://www.nhi.gov.tw/ch/np-2508-1.html" target="_blank" rel="noopener noreferrer" class="inline-link">📑 健保署完整給付規定</a>';

// 該章自己的 PDF。連結順序與章號順序不一定相同、數量也可能較少，故以檔名中的章號對應
// （…?DurgFileName=10.8.1.1._20210604.pdf）；對不到就給完整規定頁，不拿別章的 PDF 充數。
function chapterSourceLink(num, links) {
    const url = links.find(u => {
        const file = new URL(u).searchParams.get('DurgFileName') || '';
        return file.split('_')[0].replace(/\.+$/, '') === num;
    });
    return url
        ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="inline-link">📑 ${escapeHtml(num)} 章節 PDF</a>`
        : RULES_PAGE_LINK;
}

function absentChaptersNote(absent, shown, links) {
    if (!absent.length) return '';
    const rows = absent.map(d =>
        `<div>⚠ ${escapeHtml(d.chapter)} 章條文未能取得，請查閱健保署原文。${chapterSourceLink(d.chapter, links)}</div>`).join('');
    const partial = shown.some(d => !d.corrupt) ? '<div>以下僅顯示部分條文。</div>' : '';
    return `<div class="chapter-absent" role="note">${rows}${partial}</div>`;
}

// 只有舊格式會截斷；新格式恰好 3,000 字的章節是完整的。更早的資料沒有 truncated 標記，
// 改看字數是否恰為上限——建置端以 Unicode 字元計數，故用展開運算而非 .length。
function isChapterTruncated(d) {
    return !!d.legacy && (d.truncated === true || [...String(d.content || '')].length === LEGACY_CHAPTER_LIMIT);
}

// 條文框固定高度約 17 行，手機每行約 25 字；可能超出才提供展開鈕。
// 卡片收合時量不到實際高度，故以字數與行數估計，寧可多顯示。
function isLongChapter(d) {
    const text = String(d.content || '');
    return text.length > 400 || text.split('\n').length > 15;
}

function toggleChapter(btn) {
    const expanded = btn.previousElementSibling.classList.toggle('expanded');
    btn.setAttribute('aria-expanded', String(expanded));
    btn.textContent = expanded ? '收合條文' : '展開全文';
    // 收合長條文後，畫面會停在很下方的內容；捲回條文開頭
    if (!expanded) btn.closest('.chapter-details').scrollIntoView({ block: 'nearest' });
}

// ── 回到頁首 ──────────────────────────────────────────────────
const BACK_TO_TOP_AFTER = 600;   // px，約一個螢幕
const backToTop = document.getElementById('backToTop');
const updateBackToTop = () => { backToTop.hidden = window.scrollY < BACK_TO_TOP_AFTER; };
window.addEventListener('scroll', updateBackToTop, { passive: true });
backToTop.addEventListener('click', () => window.scrollTo(0, 0));
updateBackToTop();   // 重新整理後瀏覽器可能還原到原捲動位置

function toggleCard(headerEl) {
    headerEl.closest('.drug-card').classList.toggle('expanded');
}

// ── 複製健保代號 ──────────────────────────────────────────────
function copyNhiCode(code, btn) {
    // 一律用 textContent：code 來自資料，寫進 innerHTML 會是另一個注入點
    const orig = btn.textContent;
    const done = msg => {
        btn.textContent = msg;
        setTimeout(() => { btn.textContent = orig; }, 2000);
    };

    navigator.clipboard.writeText(code).then(() => {
        btn.style.background = 'var(--green-border)';
        btn.style.color = 'white';
        btn.style.borderColor = 'var(--green-border)';
        btn.textContent = '✓ 已複製 ' + code;
        setTimeout(() => {
            btn.textContent = orig;
            btn.style.background = '';
            btn.style.color = '';
            btn.style.borderColor = '';
        }, 2000);
    }).catch(() => {
        // fallback：選取文字讓使用者手動複製
        const tmp = document.createElement('input');
        tmp.value = code;
        document.body.appendChild(tmp);
        tmp.select();
        try { document.execCommand('copy'); } catch(e) {}
        document.body.removeChild(tmp);
        done('已複製: ' + code);
    });
}

// ── HTML escape ───────────────────────────────────────────────
function escapeHtml(s) {
    if (!s) return '';
    return String(s).replace(/[&<>"']/g, c => ({
        '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
    }[c]));
}
// ── URL 白名單 ────────────────────────────────────────────────
// 原本以 escapeAttr()（只跳脫雙引號）處理 href，無法阻擋 javascript:／data:
// 等可執行 scheme。資料雖來自政府 API，仍須驗證：上游一旦被污染，
// 使用者點擊即執行任意內容，或被導向偽造的藥品資訊頁。
//
// 實測現行資料的 83,491 個 URL 全為 https，且僅來自 fda.gov.tw 與
// nhi.gov.tw 兩個網域，故可同時限制 scheme 與網域而不影響既有連結。
// 用網域後綴而非完整 hostname 比對，官方新增子網域時才不會靜默失連。
// dailymed.nlm.nih.gov：美國仿單參考區塊的導覽連結（docs/plan-us-label.md D10）。
// 只放行此完整子網域，不放寬到 nih.gov——其餘 NIH 網站與本工具無關。
const ALLOWED_URL_DOMAINS = ['fda.gov.tw', 'nhi.gov.tw', 'dailymed.nlm.nih.gov'];

function safeUrl(raw) {
    if (!raw) return '';
    let u;
    try {
        u = new URL(String(raw));   // 不給 base：相對路徑一律視為不合法
    } catch {
        return '';
    }
    if (u.protocol !== 'https:') return '';
    const h = u.hostname;
    const ok = ALLOWED_URL_DOMAINS.some(d => h === d || h.endsWith('.' + d));
    return ok ? u.href : '';
}

// ── 健保藥價歷史連結（NHI-drug-price-history，Phase 3）─────────────
// 目標為自家網站、網址前綴寫死，不是上游資料提供的 URL，故不放寬 safeUrl() 的官方網域白名單。
// 代號須為 10 碼英數（健保藥品代號格式）才產生連結：資料若被污染，最多是不出現連結，
// 不會把任意字串帶進 href。
const PRICE_HISTORY_BASE = 'https://liangrxdev.github.io/NHI-drug-price-history/';
const NHI_CODE_RE = /^[A-Za-z0-9]{10}$/;

function priceHistoryUrl(code) {
    const c = String(code || '').trim();
    if (!NHI_CODE_RE.test(c)) return '';
    return `${PRICE_HISTORY_BASE}?code=${encodeURIComponent(c.toUpperCase())}`;
}

// ── 台灣仿單重點（食藥署 GetDrugDoc；docs/plan-tw-label.md）──────────────
// 展開時才經 Worker 代查單筆。原則「寧可不顯示」：逾時、格式不符、含圖片、過長一律改連官方仿單，
// 三節各自判斷。內容只以 createElement 建立白名單標籤，仿單文字不經 innerHTML。
// 空字串＝停用（整塊不出現）。取得食藥署授權確認前維持停用；本機開發由 worker/dev.mjs 同源代理。
const TW_LABEL_API = '';
const TW_LABEL_DEV_API = '/__tw_label';
const TW_LABEL_TIMEOUT_MS = 25000;
// 證別代碼：食藥署《藥品電子仿單交換格式》附錄一。未列者不發查詢
const TW_LICENSE_CODES = {
    '衛署藥製': '01', '衛署藥輸': '02', '衛署成製': '03', '衛署菌疫製': '09', '衛署菌疫輸': '10',
    '內衛藥製': '12', '內衛藥輸': '13', '內衛成製': '14', '內衛菌疫製': '15', '內衛菌疫輸': '16',
    '衛署成輸': '19', '衛署罕藥輸': '20', '衛署罕藥製': '21', '衛署罕菌疫輸': '22', '衛署罕菌疫製': '23',
    '衛署藥陸輸': '41',
    '衛部藥製': '51', '衛部藥輸': '52', '衛部成製': '53', '衛部菌疫製': '59', '衛部菌疫輸': '60',
    '衛部成輸': '69', '衛部罕藥輸': '70', '衛部罕藥製': '71', '衛部罕菌疫輸': '72', '衛部罕菌疫製': '73',
    '衛部藥陸輸': '91',
};

function twLabelApi() {
    return TW_LABEL_API || (['localhost', '127.0.0.1'].includes(location.hostname) ? TW_LABEL_DEV_API : '');
}

function twLicenseCode(license) {
    const m = /^(.+?)字第(\d{6}|R\d{5})號$/.exec(String(license || '').trim());
    return m && Object.hasOwn(TW_LICENSE_CODES, m[1]) ? TW_LICENSE_CODES[m[1]] + m[2] : '';
}

function buildTwLabelSection(drug) {
    const code = twLicenseCode(drug.licenseNumber);
    if (!twLabelApi() || drug.isRawMaterial || !code) return '';
    return `
        <details class="us-label tw-label" data-tw-code="${code}" data-tw-license="${escapeHtml(drug.licenseNumber.trim())}" data-tw-url="${escapeHtml(safeUrl(drug.fdaPackageUrl))}">
            <summary class="us-label-summary tw-label-summary">📄 台灣仿單重點（用法用量、懷孕、哺乳）</summary>
            <div class="us-label-body tw-label-body" aria-live="polite"></div>
        </details>`;
}

// 節點＝字串 | [標籤, 子節點] | [標籤, 子節點, {屬性}]，由 Worker 產生。
// 鍵＝標籤，值＝允許的父層（null 表示不限）；不在表內、父層不符或屬性不合即拋錯，整區不顯示
const TW_NODE_PARENTS = {
    p: null, strong: null, em: null, u: null, s: null, sup: null, sub: null, ul: null, ol: null, table: null,
    h: ['#'], n: ['#'], li: ['ul', 'ol'], thead: ['table'], tbody: ['table'],
    tr: ['table', 'thead', 'tbody'], td: ['tr'], th: ['tr'],
};
const TW_STRUCT_TAGS = new Set(['table', 'thead', 'tbody', 'tr', 'ul', 'ol']);

function twAppend(parentEl, nodes, parentTag) {
    if (!Array.isArray(nodes)) throw new Error('仿單內容格式不符');
    for (const node of nodes) {
        if (typeof node === 'string') {
            if (TW_STRUCT_TAGS.has(parentTag)) {
                if (node.trim()) throw new Error('仿單表格內容格式不符');
                continue;
            }
            parentEl.appendChild(document.createTextNode(node));
            continue;
        }
        if (!Array.isArray(node) || node.length < 2 || node.length > 3 || typeof node[0] !== 'string'
            || !Object.hasOwn(TW_NODE_PARENTS, node[0])) throw new Error('仿單內容格式不符');
        const [tag, children, attrs = {}] = node;
        const parents = TW_NODE_PARENTS[tag];
        if (parents ? !parents.includes(parentTag) : TW_STRUCT_TAGS.has(parentTag)) {
            throw new Error('仿單內容格式不符');
        }
        if (tag === 'n') {
            parentEl.appendChild(twMessage('仿單此小節未填載。'));
            continue;
        }
        const el = document.createElement(tag === 'h' ? 'div' : tag);
        if (tag === 'h') el.className = 'tw-label-subhead';
        for (const [k, v] of Object.entries(attrs)) {
            const int = Number.isInteger(v) && v >= 0;
            if (k === 'cs' && int && v <= 60 && (tag === 'td' || tag === 'th')) el.colSpan = v;
            else if (k === 'rs' && int && v <= 60 && (tag === 'td' || tag === 'th')) el.rowSpan = v;
            else if (k === 'start' && int && tag === 'ol') el.start = v;
            else if (k === 'type' && /^[aAiI]$/.test(v) && tag === 'ol') el.type = v;
            else throw new Error('仿單內容格式不符');
        }
        twAppend(el, children, tag);
        if (tag === 'table') {
            // 寬表格在自己的框內橫向捲動；tabindex 讓鍵盤也能捲
            const wrap = document.createElement('div');
            wrap.className = 'tw-label-table';
            wrap.tabIndex = 0;
            wrap.setAttribute('role', 'region');
            wrap.setAttribute('aria-label', '仿單表格');
            wrap.appendChild(el);
            parentEl.appendChild(wrap);
        } else {
            parentEl.appendChild(el);
        }
    }
}

function twMessage(text, url) {
    const p = document.createElement('p');
    p.className = 'us-label-msg';
    p.textContent = text;
    const link = url === undefined ? null : twOfficialLink(url);
    if (link) p.append(' ', link);
    return p;
}

function twOfficialLink(url) {
    const href = safeUrl(url);
    if (!href) return null;
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = 'inline-link';
    a.textContent = '開啟官方電子仿單 ↗';
    return a;
}

const TW_SECTIONS = [['usage', '📝 用法及用量'], ['preg', '🤰 懷孕'], ['lact', '🍼 哺乳']];
const TW_SECTION_MSG = {
    format: '此仿單格式不同，本站無法正確擷取這一節，請看官方仿單。',
    image: '這一節含圖片（可能是劑量表），為避免內容不完整，請看官方仿單。',
    long: '這一節內容過長，為避免只看到部分內容，請看官方仿單。',
};

function twText(nodes) {
    const box = document.createElement('div');
    box.className = 'tw-label-text';
    twAppend(box, nodes, '#');
    if (!box.textContent.trim()) throw new Error('仿單內容為空');
    return box;
}

function twSection(key, title, sec, url) {
    const wrap = document.createElement('section');
    wrap.className = 'us-label-section';
    wrap.dataset.twSection = key;
    const head = document.createElement('div');
    head.className = 'us-label-heading';
    head.textContent = title;
    wrap.appendChild(head);
    if (sec.st === 'ok') {
        wrap.appendChild(twText(sec.b));
    } else if (sec.st === 'empty') {
        wrap.appendChild(twMessage(key === 'usage'
            ? '仿單此節未填載，請看官方仿單。' : '仿單此節未填載，不代表可安全使用；相關內容可能寫在其他章節。', url));
        if (sec.parent !== undefined) {
            const sub = document.createElement('div');
            sub.className = 'us-label-secname';
            sub.textContent = '同仿單上層「第 6 節」的文字：';
            wrap.append(sub, twText(sec.parent));
        }
    } else if (Object.hasOwn(TW_SECTION_MSG, sec.st)) {
        wrap.appendChild(twMessage(TW_SECTION_MSG[sec.st], url));
    } else {
        throw new Error('未知的章節狀態');
    }
    return wrap;
}

function fmtTwTime(iso) {
    const t = Date.parse(iso);
    if (Number.isNaN(t)) throw new Error('查詢時間格式不符');
    return new Date(t + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
}

// 任何一處不符契約就拋錯：由呼叫端顯示「暫時無法取得」，不顯示半套內容
function renderTwLabel(data, license, url) {
    const frag = document.createDocumentFragment();
    if (!isPlainObject(data) || data.v !== 1 || !(data.ttl > 0)) throw new Error('仿單回應格式不符');
    const time = fmtTwTime(data.fetchedAt);
    if (data.status === 'none') {
        frag.append(twMessage('查無此許可證的電子仿單資料，不代表沒有仿單；請看官方網站或 PDF 仿單。', url));
        return frag;
    }
    if (data.status !== 'ok' || !isPlainObject(data.sections)) throw new Error('仿單回應格式不符');
    if (data.license !== license) throw new Error('回傳的許可證字號與本品項不符');
    if (!ISO_DATE_RE.test(data.vdate)) throw new Error('仿單版本日期格式不符');

    const secs = TW_SECTIONS.map(([k]) => data.sections[k]);
    if (!secs.every(isPlainObject)) throw new Error('仿單回應缺少章節');
    if (secs.every(s => s.st === 'format')) {
        frag.appendChild(twMessage('此仿單格式不同（多為指示藥、成藥），本站未擷取內容，請看官方仿單。', url));
        return frag;
    }

    const source = document.createElement('p');
    source.className = 'us-label-disclaimer';
    source.textContent = `食藥署電子仿單原文節錄。仿單版本日期 ${data.vdate}；查詢時間 ${time}（台灣時間）。` +
        '僅列三節，警語、禁忌與交互作用請看完整仿單。';
    const link = twOfficialLink(url);
    if (link) source.append(' ', link);
    frag.appendChild(source);
    // 用法用量常有好幾個螢幕長，提供直接跳到懷孕、哺乳的按鈕
    const nav = document.createElement('div');
    nav.className = 'tw-label-nav';
    for (const [k, title] of TW_SECTIONS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'link-btn link-btn-outline tw-label-jump';
        btn.dataset.twJump = k;
        btn.textContent = title;
        nav.appendChild(btn);
    }
    frag.appendChild(nav);
    TW_SECTIONS.forEach(([k, title], i) => frag.appendChild(twSection(k, title, secs[i], url)));
    return frag;
}

async function fetchTwLabel(code) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TW_LABEL_TIMEOUT_MS);
    try {
        const r = await fetch(`${twLabelApi()}/label?license=${encodeURIComponent(code)}`,
            { signal: ctrl.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (r.status === 429) throw Object.assign(new Error('HTTP 429'), { busy: true });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.json();
    } finally {
        clearTimeout(timer);
    }
}

function twRetryView(text, url) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'link-btn link-btn-outline tw-label-retry';
    btn.textContent = '重新查詢';
    return [twMessage(text, url), btn];
}

async function loadTwLabelInto(details) {
    if (!details || details.dataset.twReady === '1' || details.dataset.twLoading === '1') return;
    const { twCode, twLicense, twUrl } = details.dataset;
    const body = details.querySelector('.tw-label-body');
    details.dataset.twLoading = '1';
    body.replaceChildren(twMessage('正在查詢食藥署電子仿單，約需數秒…'));
    try {
        const data = await fetchTwLabel(twCode);
        body.replaceChildren(renderTwLabel(data, twLicense, twUrl));
        details.dataset.twReady = '1';
        // 頁面可能整天開著：滿 24 小時即撤下，不讓舊內容留在畫面上
        setTimeout(() => {
            delete details.dataset.twReady;
            body.replaceChildren(...twRetryView('內容已逾時效，請重新查詢。', twUrl));
        }, Math.min(data.ttl, 86400) * 1000);
    } catch (err) {
        console.error('台灣仿單載入失敗:', err);
        body.replaceChildren(...twRetryView(err && err.busy
            ? '查詢次數過多，請一分鐘後再試，或直接看官方仿單。' : '暫時無法取得電子仿單內容，請重新查詢，或直接看官方仿單。', twUrl));
    } finally {
        delete details.dataset.twLoading;
    }
}

// ── 美國處方藥仿單參考（openFDA；docs/plan-us-label.md）────────────────
// 狀態語義的唯一權威定義在規格 §6.3，這裡只負責呈現。依 G3 只做正面陳述：
// 「未找到 BW」絕不可寫成「沒有 BW」——openFDA 約三成仿單缺結構化資料，無法比對。
const US_LABEL_DISCLAIMER =
    '以下為 openFDA 收錄之美國處方藥仿單內容，依成分與給藥途徑比對，並非本品項的台灣核准資訊；' +
    '適應症、劑量與警語可能不同。不可取代醫師或藥師的專業判斷。';
const DAILYMED_SETID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const US_SECTION_NAMES = {
    'pregnancy': '8.1 Pregnancy',
    'teratogenic_effects': 'Pregnancy（舊格式）',
    '8.1 Pregnancy': '8.1 Pregnancy',
    '8.2 Lactation': '8.2 Lactation',
    'nursing_mothers': 'Nursing Mothers（舊格式）',
};
// ── 資料契約：與 sw.js 同名函式、us_label.py 的 validate_result／validate_output 為同一份，
// 三處須同步；tests/fixtures/us_label_contract.json 的反例三方都跑（Codex 審查 CR1／CR2）
const US_LABEL_STATES = new Set(['bw', 'nobw', 'nomatch', 'unavailable']);
const US_PREG_SECTIONS = new Set(['pregnancy', '8.1 Pregnancy', 'teratogenic_effects']);
const US_LACT_SECTIONS = new Set(['8.2 Lactation', 'nursing_mothers']);
const US_SOURCE_FIELDS = new Set(['id', 'v', 'name', 'mfr', 'app', 'eff']);
const US_ENTRY_FIELDS = ['s', 'n', 'm', 'r', 'preg', 'lact'];

const isPlainObject = o => !!o && typeof o === 'object' && !Array.isArray(o);
const hasExactKeys = (o, keys) => Object.keys(o).length === keys.length && keys.every(k => k in o);
const hasText = a => Array.isArray(a) && a.every(t => typeof t === 'string') && a.some(t => t.trim());

function isValidUsSource(s) {
    return isPlainObject(s) && Object.keys(s).every(k => US_SOURCE_FIELDS.has(k))
        && Object.values(s).every(v => typeof v === 'string') && !!s.id;
}

function isValidUsSection(sec, names, extraStates) {
    if (!isPlainObject(sec)) return false;
    if (sec.st === 'ok') return hasExactKeys(sec, ['st', 'sec', 't']) && names.has(sec.sec) && hasText(sec.t);
    return (sec.st === 'none' || extraStates.includes(sec.st)) && hasExactKeys(sec, ['st']);
}

function isValidUsLabelEntry(e) {
    if (!isPlainObject(e) || !US_LABEL_STATES.has(e.s)) return false;
    if (e.s === 'nomatch' || e.s === 'unavailable') return hasExactKeys(e, ['s']);
    // ①② 都建立在 C 非空之上（§6.3）：N≥1
    if (!Number.isInteger(e.n) || !Number.isInteger(e.m) || e.n < 1 || e.m < 0 || e.m > e.n) return false;
    if (!isValidUsSource(e.r) || !isValidUsSection(e.preg, US_PREG_SECTIONS, [])
        || !isValidUsSection(e.lact, US_LACT_SECTIONS, ['unextractable'])) return false;
    if (e.s === 'bw') {
        if ('b' in e && !isValidUsSource(e.b)) return false;
        return e.m >= 1 && hasText(e.bw)
            && Object.keys(e).every(k => US_ENTRY_FIELDS.includes(k) || k === 'bw' || k === 'b');
    }
    return e.m === 0 && hasExactKeys(e, US_ENTRY_FIELDS);
}

// 整份檔案：_meta 宣稱的鍵數與各狀態計數須與實際內容一致——殘缺但每筆合法的檔案也要拒收
function isValidUsLabelData(data) {
    const meta = data && data._meta, d = data && data.data;
    if (!isPlainObject(meta) || !isPlainObject(d)) return false;
    const vals = Object.values(d);
    if (!vals.length || meta.matchRulesVersion !== US_LABEL_RULES_VERSION || meta.keys !== vals.length) return false;
    if (!vals.every(isValidUsLabelEntry) || !isPlainObject(meta.counts)) return false;
    const actual = { bw: 0, nobw: 0, nomatch: 0, unavailable: 0 };
    vals.forEach(v => { actual[v.s]++; });
    return hasExactKeys(meta.counts, Object.keys(actual))
        && Object.keys(actual).every(s => meta.counts[s] === actual[s]);
}

// set_id 須為 UUID 才產生連結：資料若被污染，最多是不出現連結
function dailyMedSetUrl(setId) {
    const s = String(setId || '');
    if (!DAILYMED_SETID_RE.test(s)) return '';
    return safeUrl(`https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${s.toLowerCase()}`);
}

function dailyMedSearchUrl(key) {
    const ings = String(key || '').split('|')[1];
    if (!ings) return '';
    const q = encodeURIComponent(ings.split('+').join(' '));
    return safeUrl(`https://dailymed.nlm.nih.gov/dailymed/search.cfm?labeltype=all&query=${q}`);
}

function externalLink(href, text) {
    return href
        ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" class="inline-link us-label-link">${text}</a>`
        : '';
}

function fmtDate8(s) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(s || ''));
    return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

function usSourceLine(src) {
    if (!src || typeof src !== 'object') return '';
    const bits = [
        `<strong>${escapeHtml(src.name || '（未具名）')}</strong>`,
        src.mfr ? escapeHtml(src.mfr) : '',
        src.app ? escapeHtml(src.app) : '',
        fmtDate8(src.eff) ? `生效日 ${fmtDate8(src.eff)}` : '',
    ].filter(Boolean).join(' · ');
    return `${bits} ${externalLink(dailyMedSetUrl(src.id), 'DailyMed 目前版本（可能比本站資料新）↗')}`;
}

function usTextBlock(arr) {
    const parts = (Array.isArray(arr) ? arr : []).filter(t => typeof t === 'string' && t.trim());
    return `<div class="us-label-text">${parts.map(escapeHtml).join('\n\n')}</div>`;
}

function usSectionHtml(title, sec, rep) {
    let inner;
    if (sec && sec.st === 'ok' && Array.isArray(sec.t)) {
        const name = US_SECTION_NAMES[sec.sec] || '';
        inner = `${name ? `<div class="us-label-secname">${escapeHtml(name)}</div>` : ''}${usTextBlock(sec.t)}`;
    } else if (sec && sec.st === 'unextractable') {
        inner = `<p class="us-label-msg">無法自動擷取此段落，請見 DailyMed。 ${externalLink(dailyMedSetUrl(rep && rep.id), 'DailyMed ↗')}</p>`;
    } else {
        inner = '<p class="us-label-msg">代表仿單中未找到此段落。</p>';
    }
    return `<div class="us-label-section"><div class="us-label-heading">${title}</div>${inner}</div>`;
}

function usLabelShell(inner) {
    return `<p class="us-label-disclaimer">${US_LABEL_DISCLAIMER}</p>${inner}`;
}

const US_UNAVAILABLE_HTML = '<p class="us-label-msg">美國仿單資料暫時無法提供。</p>';

function usNoMatchHtml(key) {
    return `<p class="us-label-msg">查無可對應的美國處方藥仿單。 ${externalLink(dailyMedSearchUrl(key), '在 DailyMed 搜尋 ↗')}</p>`;
}

function renderUsLabel(entry, key, meta) {
    if (!isValidUsLabelEntry(entry) || entry.s === 'unavailable') return usLabelShell(US_UNAVAILABLE_HTML);
    if (entry.s === 'nomatch') return usLabelShell(usNoMatchHtml(key));

    const n = entry.n, m = entry.m;
    const parts = [];
    if (entry.s === 'bw') {
        const note = entry.b
            ? `<p class="us-label-note">代表仿單中未找到 Boxed Warning，以下取自另一份仿單：${usSourceLine(entry.b)}</p>`
            : '';
        parts.push(`<div class="us-label-bw">
            <div class="us-label-heading">⚠️ Boxed Warning</div>${note}${usTextBlock(entry.bw)}
        </div>
        <p class="us-label-stat">openFDA 可比對的 ${n} 份參考仿單中，${m} 份列有 Boxed Warning。</p>`);
    } else {
        parts.push(`<p class="us-label-msg us-label-nobw">在 openFDA 可比對的 ${n} 份美國處方藥仿單中<strong>未找到</strong> Boxed Warning。` +
            `openFDA 約三成仿單缺結構化資料、無法比對，<strong>不代表本成分沒有 Boxed Warning</strong>，請至 DailyMed 確認。 ` +
            `${externalLink(dailyMedSearchUrl(key), '在 DailyMed 搜尋 ↗')}</p>`);
    }
    parts.push(usSectionHtml('🤰 懷孕', entry.preg, entry.r));
    parts.push(usSectionHtml('🍼 哺乳', entry.lact, entry.r));

    const others = n > 1
        ? `同成分同途徑另有 ${n - 1} 份仿單，內容可能因改版時間而略有差異，請見 DailyMed。` : '';
    const exportDate = meta && typeof meta.openfdaExportDate === 'string' ? escapeHtml(meta.openfdaExportDate) : '未知';
    const built = buildDateText(versionInfo && versionInfo.usLabelGeneratedAt);
    parts.push(`<div class="us-label-source">
        <div>代表仿單：${usSourceLine(entry.r)}</div>
        <div>${others}openFDA 資料日期 ${exportDate}；本站建置 ${escapeHtml(built)}。</div>
    </div>`);
    return usLabelShell(parts.join(''));
}

function buildUsLabelSection(drug) {
    // 主資料尚未含此功能（舊版快取）時整塊不顯示；有此功能後，缺欄位一律視為不可用
    if (drugsMeta.usLabelRulesVersion === undefined && !drug.usLabelKey && !drug.usLabelStatus) return '';
    const key = typeof drug.usLabelKey === 'string' ? drug.usLabelKey : '';
    if (!key && drug.usLabelStatus === 'notApplicable') return '';
    const body = key
        ? '<p class="us-label-msg">載入中…</p>'
        : usLabelShell(drug.usLabelStatus === 'noMatch' ? usNoMatchHtml('') : US_UNAVAILABLE_HTML);
    const attr = key ? `data-us-key="${escapeHtml(key)}"` : 'data-us-ready="1"';
    return `
        <details class="us-label" ${attr}>
            <summary class="us-label-summary">🌐 美國處方藥仿單參考（openFDA）</summary>
            <div class="us-label-body" aria-live="polite">${body}</div>
        </details>`;
}

// single-flight：多張卡片同時展開只抓一次；失敗不快取，下次展開可重試
let usLabelPromise = null;

function fetchUsLabelData() {
    if (!usLabelPromise) {
        usLabelPromise = fetch(US_LABEL_URL)
            .then(r => {
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return r.json();
            })
            .then(json => {
                // 整份檔案層級的問題（版本不符、殘缺、違約）丟出錯誤：不快取，下次展開可重試。
                // 單一鍵缺失則是資料狀態，由 loadUsLabelInto 顯示不可用（Codex 審查 CR4）
                if (drugsMeta.usLabelRulesVersion !== US_LABEL_RULES_VERSION || !isValidUsLabelData(json)) {
                    throw new Error('美國仿單資料版本或格式不符');
                }
                return json;
            })
            .catch(err => { usLabelPromise = null; throw err; });
    }
    return usLabelPromise;
}

async function loadUsLabelInto(details) {
    if (!details || details.dataset.usReady === '1' || details.dataset.usLoading === '1') return;
    const key = details.dataset.usKey || '';
    const body = details.querySelector('.us-label-body');
    details.dataset.usLoading = '1';
    try {
        const json = await fetchUsLabelData();
        // 只渲染本卡片自己的鍵；hasOwnProperty 避免 "__proto__" 之類的鍵讀到原型
        const entry = Object.prototype.hasOwnProperty.call(json.data, key) ? json.data[key] : null;
        body.innerHTML = renderUsLabel(entry, key, json._meta);
        details.dataset.usReady = '1';
    } catch (err) {
        console.error('美國仿單資料載入失敗:', err);
        body.innerHTML = usLabelShell(US_UNAVAILABLE_HTML);   // 不標 ready：再次展開可重試
    } finally {
        delete details.dataset.usLoading;
    }
}

// ── 仿單連結分類（API 39）──────────────────────────────────────
// build_data.py 依序放入「仿單」「外盒」兩欄並略過空值，陣列位置因此不代表類型：
// 只有外盒的品項（實測 1,914 筆）會被位置判斷標成「舊版仿單」。改依 URL 路徑判斷。
// /exportpdf/{許可證} 實測不是 PDF，會轉址到電子仿單頁並自動彈出驗證碼匯出視窗，
// 與「電子仿單（新版）」重複，故不渲染（2026-10-12）。
const PACKAGE_LINK_KINDS = [
    { re: /^\/insert\/pdfcasefile\//, kind: 'insert', label: 'PDF 仿單' },
    { re: /^\/insert\/lablefiles\//,  kind: 'label',  label: '外盒/標籤' },
    { re: /^\/exportpdf\//,           kind: 'export', label: '' },
];

// API 39／42 的單一欄位可能以「;」串接多個網址（實測仿單 8,927 張證、外觀圖 419 張證），
// 原樣當成一個 URL 會讓第二個以後的檔案變成查詢字串而點不到。拆開並去重（保持原順序）。
function splitLinks(list) {
    const seen = new Set(), out = [];
    for (const raw of list || []) {
        for (const part of String(raw).split(';')) {
            const t = part.trim();
            if (t && !seen.has(t)) { seen.add(t); out.push(t); }
        }
    }
    return out;
}

// 同類連結超過此數即收進 <details>，避免單張卡片出現數十顆按鈕（外盒圖最多 36 張）
const LINK_GROUP_THRESHOLD = 2;

function linkButtons(hrefs, icon, label, groupAbove = LINK_GROUP_THRESHOLD) {
    if (!hrefs.length) return '';
    const btns = hrefs.map((href, i) =>
        `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" class="link-btn link-btn-outline">${icon} ${label}${hrefs.length > 1 ? ' ' + (i + 1) : ''}</a>`
    ).join('');
    if (hrefs.length <= groupAbove) return btns;
    return `<details class="link-group">
            <summary class="link-btn link-btn-outline">${icon} ${label}（${hrefs.length}）</summary>
            <div class="link-group-list">${btns}</div>
        </details>`;
}

function classifyPackageLink(raw) {
    const href = safeUrl(raw);
    if (!href) return null;
    const path = new URL(href).pathname;
    const hit = PACKAGE_LINK_KINDS.find(k => k.re.test(path));
    return hit ? { href, kind: hit.kind, label: hit.label }
               : { href, kind: 'other', label: '其他連結' };
}

// ── 用法用量：濾除「只是轉介仿單」的登載文字 ──────────────────────
// API 37 的用法用量欄約八成是「詳見仿單」「製劑原料」這類無內容文字（寫法變體上百種）。
// 誤藏 = 藥師漏看實質內容；誤顯 = 多一行雜訊。故寧可顯示：整段去標點後須「完全」
// 符合轉介句型才隱藏，混合型（「每次1至2滴。請詳見仿單」）照常顯示。
const USAGE_PUNCT_RE = /[\s。．.，,、；;:：!！?？()（）「」『』【】\[\]]/g;
const USAGE_RX_ONLY = '(本藥須由醫師處方使用|本藥限由醫師使用|醫師處方藥品)';
const USAGE_REFERRAL_RE = new RegExp(
    `^${USAGE_RX_ONLY}?` +
    '(內容|詳細內容|詳細用法用量|詳細敘述|用法用量)?(請)?' +
    '(詳見|詳如|詳閱|詳參|參閱|參照|參見|參考|依|如|見)' +
    '(中文|藥品|核定)?(仿單|說明書|電子仿單核定本|仿單核定本|核定本)' +
    '(說明書|說明|擬稿|所載|所述|內容)?(刊載)?(後)?(使用)?' +
    `${USAGE_RX_ONLY}?$`
);
const USAGE_NON_CONTENT_RE = new RegExp(
    '^(製劑原料藥?|原料藥|原料製劑|專供.{0,6}製劑(之)?用|(本品|本產品)為原料藥\\D{0,12}|' +
    `${USAGE_RX_ONLY})$`
);

function isPlaceholderUsage(text) {
    const s = String(text || '').replace(USAGE_PUNCT_RE, '');
    // 去標點後無任何文字或數字（如「*」）亦視為無內容
    return !/[\p{L}\p{N}]/u.test(s) || USAGE_REFERRAL_RE.test(s) || USAGE_NON_CONTENT_RE.test(s);
}

// ── Autosuggest ───────────────────────────────────────────────
const SUGGEST_MIN_CHARS = 2;
const SUGGEST_PER_GROUP = 5;
let suggestions   = [];   // [{ type:'atc'|'ingredient'|'name', text, count }]
let suggestActive = -1;   // 鍵盤選取中的索引
let suggestTimer  = null;

// 前綴命中優先於中段命中，較符合使用者輸入直覺
function rankMatches(list, lower, limit) {
    const prefix = [], substr = [];
    for (const item of list) {
        const pos = item.lower.indexOf(lower);
        if (pos === 0)      prefix.push(item);
        else if (pos > 0)   substr.push(item);
        if (prefix.length >= limit) break;
    }
    return prefix.concat(substr).slice(0, limit);
}

function buildSuggestions(keyword) {
    // ATC 範圍不給品名／成分建議：點了會把藥名丟進 ATC 搜尋而得到格式錯誤
    if (currentScope === 'atc') return [];
    const lower = keyword.toLowerCase();
    const out = [];

    // 輸入長得像 ATC（≥3 碼且有命中）→ 提示「以 ATC 搜尋」，點選才切換範圍（不靜默改變結果集）。
    // 「全部」範圍刻意不併入 ATC 比對：C09 這類短字串混入品名／成分結果會難以解讀
    const atc = normalizeAtc(keyword);
    if (atc.length >= ATC_SUGGEST_MIN && isAtcPrefix(atc)) {
        const hits = drugDatabase.reduce((n, d) => n + (atcMatches(d, atc) ? 1 : 0), 0);
        if (hits) out.push({ type:'atc', text:atc, count:hits });
    }

    // 成分建議在「品名」範圍下也顯示：預設範圍是品名，若不給這條捷徑，
    // 使用者打成分名只會拿到品名恰好含該字串的少數幾筆而不自知。
    // 點選後 applySuggestion 會明確切換範圍鈕，不會靜默改變結果集。
    rankMatches(ingredientIndex, lower, SUGGEST_PER_GROUP)
        .forEach(i => out.push({ type:'ingredient', text:i.name, count:i.count }));

    if (currentScope !== 'ingredient') {
        rankMatches(nameIndex, lower, SUGGEST_PER_GROUP)
            .forEach(n => out.push({ type:'name', text:n.name, count:0 }));
    }
    return out;
}

function renderSuggestions(keyword) {
    if (!suggestions.length) { closeSuggest(); return; }

    let html = '', lastType = null;
    suggestions.forEach((s, idx) => {
        if (s.type !== lastType) {
            html += `<div class="suggest-group">${{ atc:'🏷️ 以 ATC 搜尋', ingredient:'💊 成分' }[s.type] || '📦 品名'}</div>`;
            lastType = s.type;
        }
        const count = s.count ? `<span class="s-count">${s.count} 筆</span>` : '';
        html += `
            <div class="suggest-item${idx === suggestActive ? ' active' : ''}"
                 role="option" aria-selected="${idx === suggestActive}" data-idx="${idx}">
                <span class="s-text">${highlight(s.text, keyword)}</span>${count}
            </div>`;
    });

    suggestBox.innerHTML = html;
    suggestBox.classList.add('active');
    searchInput.setAttribute('aria-expanded', 'true');
}

function closeSuggest() {
    suggestBox.classList.remove('active');
    suggestBox.innerHTML = '';
    searchInput.setAttribute('aria-expanded', 'false');
    suggestions = [];
    suggestActive = -1;
}

function applySuggestion(idx) {
    const s = suggestions[idx];
    if (!s) return;
    searchInput.value = s.text;
    // 點選成分時自動切到成分範圍，避免成分名以品名去搜而 0 筆
    if (s.type === 'ingredient' && currentScope === 'name') setScope('ingredient');
    // 點選 ATC 提示：明確切換範圍鈕到 ATC
    if (s.type === 'atc') setScope('atc');
    closeSuggest();
    searchDrugs();
}

function moveSuggest(delta) {
    if (!suggestions.length) return;
    suggestActive = (suggestActive + delta + suggestions.length) % suggestions.length;
    renderSuggestions(searchInput.value.trim());
    suggestBox.querySelector('.suggest-item.active')?.scrollIntoView({ block:'nearest' });
}

searchInput.addEventListener('input', () => {
    clearTimeout(suggestTimer);
    const keyword = searchInput.value.trim();
    if (keyword.length < SUGGEST_MIN_CHARS) { closeSuggest(); return; }
    // debounce：品名索引達 4 萬筆，逐字掃描會有感延遲
    suggestTimer = setTimeout(() => {
        suggestActive = -1;
        suggestions = buildSuggestions(keyword);
        renderSuggestions(keyword);
    }, 150);
});

suggestBox.addEventListener('mousedown', e => {
    // mousedown 而非 click：搶在 input blur 關閉選單之前處理
    const item = e.target.closest('.suggest-item');
    if (!item) return;
    e.preventDefault();
    applySuggestion(Number(item.dataset.idx));
});

searchInput.addEventListener('blur', () => setTimeout(closeSuggest, 100));
searchInput.addEventListener('focus', () => {
    const keyword = searchInput.value.trim();
    if (keyword.length >= SUGGEST_MIN_CHARS) {
        suggestions = buildSuggestions(keyword);
        renderSuggestions(keyword);
    }
});

// ── Events ────────────────────────────────────────────────────
searchBtn.addEventListener('click', () => { closeSuggest(); searchDrugs(); });
// 清空鈕：只清搜尋框、保留目前結果；送 input 事件讓建議清單與待執行分享查詢照常收尾
document.getElementById('searchClear').addEventListener('click', () => {
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input'));
    searchInput.focus();
});
searchInput.addEventListener('keydown', e => {
    const open = suggestBox.classList.contains('active');
    switch (e.key) {
        case 'ArrowDown': if (open) { e.preventDefault(); moveSuggest(1); }  break;
        case 'ArrowUp':   if (open) { e.preventDefault(); moveSuggest(-1); } break;
        case 'Escape':    closeSuggest(); break;
        case 'Enter':
            e.preventDefault();
            if (open && suggestActive >= 0) applySuggestion(suggestActive);
            else { closeSuggest(); searchDrugs(); }
            break;
    }
});

// ── 院內清單：匯入、清除、摘要（docs/plan-formulary-share.md）──────
const FORMULARY_KIND_LABELS = [
    ['K1', '健保代號對應'], ['K2', '許可證對應'], ['K3', '代碼衝突'], ['K4', '未對應'],
];

function formularyErrorText(err) {
    // 只顯示自家錯誤訊息；其他例外的內容可能夾帶檔案片段，不顯示也不記錄
    return F && err instanceof F.FormularyError ? err.message : '無法讀取檔案';
}

function setFormularyStatus(msg, isError = false) {
    formularyStatus.textContent = msg;
    formularyStatus.classList.toggle('formulary-status-error', isError);
}

function formularyEligible() {
    return !!(formularyMatch && formularyMatch.counts.K1 + formularyMatch.counts.K2 > 0);
}

function updateFormularyControls() {
    if (!F) return;
    formularyFile.disabled = formularyBusy;
    formularyClear.disabled = formularyBusy || !formularyRecord;
    const eligible = formularyEligible();
    // 失去啟用資格時先取消勾選再停用，否則 disabled 卻 checked 會把結果全部濾掉
    if (!eligible) onlyFormularyBox.checked = false;
    onlyFormularyBox.disabled = !eligible;
    onlyFormularyHint.textContent = eligible ? ''
        : !formularyRecord ? '（尚未匯入院內清單）'
        : !formularyMatch ? '（藥品資料載入中）'
        : '（清單沒有任何可對應的健保代號或許可證字號）';
}

function renderFormularySummary(now = new Date()) {
    if (!F) return;
    formularySummary.classList.remove('formulary-stale');
    if (!formularyRecord) {
        formularySummary.textContent = formularyLoadError
            ? `🏥 院內清單：⚠ ${formularyLoadError}`
            : '🏥 院內清單：尚未匯入（點此匯入，只存在這台裝置）';
        formularyDetail.textContent = '';
        return;
    }
    const age = F.importAgeDays(formularyRecord.importedAt, now);
    let when;
    if (age === null) {
        when = '⚠ 匯入日期不明';
        formularySummary.classList.add('formulary-stale');
    } else {
        const d = new Date(Number(formularyRecord.importedAt));
        when = `匯入於 ${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}（${age} 天前）`;
        if (age > F.STALE_DAYS) {
            when = `⚠ ${when}，已超過 ${F.STALE_DAYS} 天，請確認是否需重新匯入`;
            formularySummary.classList.add('formulary-stale');
        }
    }
    formularySummary.textContent = `🏥 院內清單：${formularyRecord.fileName || '（未命名）'} · ${when}`;

    if (!formularyMatch) {
        formularyDetail.textContent = '藥品資料載入後顯示對應結果。';
        return;
    }
    const ex = formularyRecord.excluded || { noName: 0, dupCode: 0 };
    const parts = FORMULARY_KIND_LABELS.map(([k, label]) => `${label} ${formularyMatch.counts[k]}`);
    parts.push(`略過：無藥名 ${ex.noName + (formularyMatch.counts.N0 || 0)}`, `略過：院內碼重複 ${ex.dupCode}`);
    formularyDetail.textContent = `共 ${Number(formularyRecord.rawRows) || 0} 列 → ${parts.join(' · ')}`;
}

// 清單或站上資料變更後：整個可見狀態依同一份清單重算一次（關鍵字與其他篩選保留）
function rebuildFormulary() {
    if (!F) return;
    formularyMatch = formularyRecord && drugDatabase.length
        ? F.classify(formularyRecord.items, drugDatabase) : null;
    updateFormularyControls();
    renderFormularySummary();
    if (lastResults) renderResults();
}

function setFormularyBusy(busy) {
    formularyBusy = busy;
    updateFormularyControls();
}

// 匯入：解析與寫入全部成功（交易 complete）才更新畫面；任何失敗都不動既有清單與畫面
async function importFormulary(fileName, size, readBuffer) {
    if (!F || formularyBusy) return false;
    setFormularyBusy(true);
    setFormularyStatus(`讀取 ${fileName}…`);
    let ok = false;
    try {
        if (size > F.MAX_FILE_BYTES) throw new F.FormularyError('檔案超過 5 MB 上限');
        const parsed = await F.parseFormularyFile(fileName, await readBuffer());
        const record = {
            items: parsed.items,
            fileName: String(fileName || ''),
            importedAt: Date.now(),
            rawRows: parsed.rawRows,
            excluded: parsed.excluded,
        };
        await formularyStore.save(record);
        formularyRecord = record;
        formularyLoadError = '';
        ok = true;
        const notes = [];
        if (parsed.licenseDetected) {
            notes.push(`表頭沒有「許可證字號」，依內容判定「${parsed.licenseDetected.header || '（無名稱）'}」欄為許可證字號（${Math.round(parsed.licenseDetected.ratio * 100)}% 符合格式）。`);
        }
        if (!parsed.hasNhiColumn && parsed.hasLicenseColumn) {
            notes.push('清單沒有健保代號欄：只能以許可證字號對應，健保代號表不會標院內碼。');
        }
        setFormularyStatus(parsed.hasNhiColumn || parsed.hasLicenseColumn
            ? ['已匯入。', ...notes].join('')
            : '已匯入，但清單沒有健保代號或許可證字號欄：無法標示院內品項，只能做名稱比對。');
    } catch (err) {
        setFormularyStatus(`匯入失敗：${formularyErrorText(err)}（原清單未變更）`, true);
    } finally {
        setFormularyBusy(false);
    }
    if (ok) rebuildFormulary();
    return ok;
}

async function clearFormulary() {
    if (!F || formularyBusy || !formularyRecord) return false;
    setFormularyBusy(true);
    let ok = false;
    try {
        await formularyStore.clear();
        formularyRecord = null;
        ok = true;
        setFormularyStatus('已清除院內清單。');
    } catch (err) {
        setFormularyStatus(`清除失敗：${formularyErrorText(err)}`, true);
    } finally {
        setFormularyBusy(false);
    }
    if (ok) rebuildFormulary();
    return ok;
}

function loadFormulary() {
    if (!F) return Promise.resolve();
    setFormularyBusy(true);
    return formularyStore.load()
        .then(rec => {
            formularyRecord = F.isValidRecord(rec) ? rec : null;
            if (rec && !formularyRecord) formularyLoadError = '本機儲存的院內清單格式不符，請重新匯入';
        })
        .catch(err => {
            formularyRecord = null;
            formularyLoadError = `${formularyErrorText(err)}，院內功能暫不可用`;
        })
        .finally(() => {
            setFormularyBusy(false);
            rebuildFormulary();
        });
}

if (F) {
    formularyPanel.hidden = false;
    onlyFormularyWrap.hidden = false;
    formularyFile.addEventListener('change', () => {
        const file = formularyFile.files && formularyFile.files[0];
        if (file) importFormulary(file.name, file.size, () => file.arrayBuffer())
            .finally(() => { formularyFile.value = ''; });
    });
    formularyClear.addEventListener('click', () => { clearFormulary(); });
    onlyFormularyBox.addEventListener('change', () => { if (lastResults) renderResults(); });
    renderFormularySummary();
    loadFormulary();
}

// ── 分享／深連結（#q=）──────────────────────────────────────────
// 系統分享 POST 到 ./share，由 sw.js 轉址成 ./#q=…；頁面只認 #q= 一個入口（D9）。
// fragment 不會送到伺服器；讀到後立刻清除，不等資料載入（D6）。分享文字不寫入任何儲存或 console。
const SHARE_MAX_CHARS = 60;
let pendingShare = null;          // 待執行的分享查詢（只有一格）

function firstNonBlankLine(text) {
    return String(text).split(/\r\n|\r|\n/).map(s => s.trim()).find(Boolean) || '';
}

function handleShareHash() {
    const m = /^#(q|share)=([\s\S]*)$/.exec(location.hash);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    pendingShare = null;          // 任何新收到的分享都先取消舊的待執行項
    if (m[1] === 'share') {
        showError(m[2] === 'url' ? '分享的是網址：本站僅支援分享文字（如藥名）' : '分享內容讀取失敗，請改用複製貼上');
        return;
    }
    let text;
    try { text = decodeURIComponent(m[2]); }
    catch { showError('分享內容無法解讀，請改用複製貼上'); return; }
    const line = firstNonBlankLine(text);
    if (!line) return;            // 空白：不搜尋，保留畫面既有內容
    closeSuggest();
    searchInput.value = line;
    if ([...line].length > SHARE_MAX_CHARS) {
        showError(`分享文字超過 ${SHARE_MAX_CHARS} 字，未自動搜尋；請刪減成藥名後按搜尋`);
        return;
    }
    hideError();
    setScope('both');             // 分享內容多為學名；同步範圍鈕，不靜默改動結果集
    if (drugDatabase.length) searchDrugs({ fromShare: true });
    else pendingShare = line;
}

function runPendingShare() {
    const q = pendingShare;
    pendingShare = null;
    if (q !== null && searchInput.value === q) {
        // 資料載入完成時搜尋框會取得焦點並跳出建議清單，蓋住分享查詢的結果
        closeSuggest();
        searchDrugs({ fromShare: true });
    }
}

searchInput.addEventListener('input', () => { pendingShare = null; });   // 使用者動了搜尋框即取消
window.addEventListener('hashchange', handleShareHash);
handleShareHash();

initDatabase();

// ── PWA：Service Worker ────────────────────────────────────────
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js')
        .catch(err => console.warn('SW 註冊失敗:', err));

    navigator.serviceWorker.addEventListener('message', e => {
        if (e.data?.type === 'OFFLINE_MODE') {
            document.getElementById('offlineBanner').style.display = 'flex';
        }
        // 本次載入用的是快取資料，背景已取得新版；不自動重載以免中斷查詢中的操作
        if (e.data?.type === 'DATA_UPDATED') {
            document.getElementById('updateBanner').style.display = 'flex';
        }
        // 背景更新的回應未通過驗證（多為主機回傳 200 的錯誤頁）。舊快取已保留，
        // 功能不受影響，故不打擾使用者，僅留下線索供排查。
        if (e.data?.type === 'DATA_UPDATE_FAILED') {
            console.warn('背景資料更新失敗：回應未通過格式驗證，繼續使用既有快取');
        }
    });
}

// ── PWA：離線 / 上線狀態偵測 ──────────────────────────────────
// ── PWA：資料更新提示 ─────────────────────────────────────────
const updateBanner = document.getElementById('updateBanner');
document.getElementById('reloadBtn').addEventListener('click', () => location.reload());
document.getElementById('dismissUpdateBtn').addEventListener('click', () => {
    updateBanner.style.display = 'none';
});

const offlineBanner = document.getElementById('offlineBanner');
window.addEventListener('offline', () => { offlineBanner.style.display = 'flex'; });
window.addEventListener('online',  () => { offlineBanner.style.display = 'none'; });

// ── PWA：安裝提示 ──────────────────────────────────────────────
let deferredInstallPrompt = null;
const installBanner  = document.getElementById('installBanner');
const installBtn     = document.getElementById('installBtn');
const dismissInstallBtn = document.getElementById('dismissInstallBtn');

window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredInstallPrompt = e;
    installBanner.style.display = 'flex';
});

installBtn.addEventListener('click', () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    deferredInstallPrompt.userChoice.then(() => {
        deferredInstallPrompt = null;
        installBanner.style.display = 'none';
    });
});

dismissInstallBtn.addEventListener('click', () => {
    installBanner.style.display = 'none';
});

window.addEventListener('appinstalled', () => {
    installBanner.style.display = 'none';
    deferredInstallPrompt = null;
});

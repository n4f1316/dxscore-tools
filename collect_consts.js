(async () => {
  'use strict';

  // ============================================================
  //  譜面定数・BPM・ジャケット対応表の収集スクリプト
  //  （ジャケット対応表は、これまで collect_jackets.js で別に作っていたもの。1回の実行で3つのファイルを作る）
  //  レベル別ページの並び順（定数の低い順 → 同じ定数内はジャンル順）を利用して、
  //  ジャンルの並びが「後戻り」した地点を定数の段の境目とみなし、定数を割り当てる。
  // ============================================================

  // ===== 設定 =====
  const LEVEL_FROM = 23;     // 取得を始めるレベル番号（23 = Lv15）
  const LEVEL_TO = 7;        // 取得を終えるレベル番号（7 = Lv7。1〜6 は定数の範囲が不明確なので対象外）
  const WAIT_MS = 1500;      // ページ取得の間隔（サーバー負荷対策）
  const DIFF_COUNT = 5;      // BASIC〜Re:MASTER

  const GENRE_URL = (d) => `/maimai-mobile/record/musicGenre/search/?genre=99&diff=${d}`;
  const VERSION_URL = '/maimai-mobile/record/musicVersion/'; // バージョン別ページ（選択肢の最後が最新バージョン）
  // OTOGE DB と比べて直す作業ページ（集めた定数表をそのまま渡す）
  const TOOL_URL = 'https://n4f1316.github.io/dxscore-tools/consts_tool.html';
  const TOOL_ORIGIN = 'https://n4f1316.github.io';
  const DETAIL_URL = (idx) => `/maimai-mobile/record/musicDetail/?idx=${encodeURIComponent(idx)}`; // 楽曲の詳細ページ（ジャケット画像がある）
  const DETAIL_LIMIT = 40;   // ジャケットを詳細ページから調べる曲数の上限（1回の実行あたり）
  const LEVEL_URL = (n) => `/maimai-mobile/record/musicLevel/search/?level=${n}`;

  const SEL = {
    block: 'div[class*="_score_back"]', // 1譜面分の枠
    name:  '.music_name_block',         // 曲名
    score: '.music_score_block',        // 達成率・でらっくスコア
    genre: 'div.screw_block',           // ジャンル見出し（全ジャンルページ）
  };
  const KIND_ICON = 'img[src*="music_dx.png"], img[src*="music_standard.png"]';

  const DIFF_BY_CLASS = {
    basic: 'BASIC',
    advanced: 'ADVANCED',
    expert: 'EXPERT',
    master: 'MASTER',
    remaster: 'Re:MASTER',
  };

  // ============================================================
  //  補助関数
  // ============================================================

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const round1 = (x) => Math.round(x * 10) / 10;

  // 最新バージョンの名前を、バージョン別ページの選択肢から取る（取れなければ空文字）
  async function detectLatestVersion() {
    try {
      const res = await fetch(VERSION_URL, { credentials: 'include' });
      if (!res.ok) return '';
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      // name に version を含む選択欄を優先し、なければ「maimai」を含む選択肢がある選択欄を使う
      const selects = [...doc.querySelectorAll('select')];
      const sel = selects.find((x) => /version/i.test(x.name || '')) ||
        selects.find((x) => [...x.options].some((o) => /maimai/i.test(o.textContent)));
      if (!sel) return '';
      // 値が数字なら一番大きいもの、そうでなければ最後の選択肢を最新とみなす
      const opts = [...sel.options].filter((o) => o.textContent.trim());
      const num = opts.filter((o) => /^\d+$/.test(o.value));
      const latest = num.length ? num.reduce((a, b) => (Number(b.value) > Number(a.value) ? b : a)) : opts[opts.length - 1];
      return latest ? latest.textContent.replace(/\s+/g, ' ').trim() : '';
    } catch {
      return '';
    }
  }
  // バージョン名 → ファイル名に使う短い名前（例：「maimai でらっくす CiRCLE PLUS」→「circleplus」）
  function versionSlug(name) {
    return String(name || '')
      .replace(/^maimai\s*(でらっくす|DX|ＤＸ)?\s*/i, '')
      .replace(/^でらっくす\s*/, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
  }

  // level パラメータ → 表示ラベルと定数の範囲、段数
  function levelInfo(n) {
    let info;
    if (n <= 6) {
      info = { label: String(n), min: n, max: n + 0.9 };
    } else {
      const base = 7 + Math.floor((n - 7) / 2);
      const plus = (n - 7) % 2 === 1;
      info = plus
        ? { label: `${base}+`, min: base + 0.6, max: base + 0.9 }
        : { label: String(base), min: base, max: base + 0.5 };
      if (base === 15 && !plus) info.max = 15.0; // Lv15 は 15.0 のみ
    }
    info.steps = Math.round((info.max - info.min) * 10) + 1;
    return info;
  }

  // 各枠の直後にある最初のDX/STアイコンをその譜面の種別とする
  function buildKindMap(doc) {
    const map = new Map();
    let pending = null;
    doc.querySelectorAll(`${SEL.block}, ${KIND_ICON}`).forEach((el) => {
      if (el.tagName === 'IMG') {
        if (pending) {
          map.set(pending, (el.getAttribute('src') ?? '').includes('music_standard') ? 'ST' : 'DX');
          pending = null;
        }
      } else {
        pending = el;
      }
    });
    return map;
  }

  // ページ内の譜面を上から順に読み取る（全ジャンルページではジャンル見出しも読む）
  function parseCharts(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const kindMap = buildKindMap(doc);
    const charts = [];
    let genre = null;

    doc.querySelectorAll(`${SEL.genre}, ${SEL.block}`).forEach((el) => {
      if (el.matches(SEL.genre)) {
        genre = el.textContent.trim();
        return;
      }
      const m = el.className.match(/music_(\w+?)_score_back/);
      const diff = DIFF_BY_CLASS[m?.[1]];
      if (!diff) return; // 宴など

      const nameRaw = el.querySelector(SEL.name)?.textContent ?? '';
      // 曲名「　」（全角スペース1文字）は trim() で空になるので、そのときだけ半角の空白と改行だけ削る（ほかの曲はこれまでどおり）
      const name = nameRaw.trim() || nameRaw.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
      if (!name) return;

      // でらっくスコアの最大値（未プレーだと表示がないので null）
      let max = null;
      el.querySelectorAll(SEL.score).forEach((s) => {
        const t = s.textContent.replace(/,/g, '').match(/(\d+)\s*\/\s*(\d+)/);
        if (t && Number(t[2]) > 0) max = Number(t[2]);
      });

      const kind = kindMap.get(el) ?? '?';
      const key = `${name}|${kind}|${diff}`;
      const idx = el.querySelector('input[name="idx"]')?.value ?? el.closest('form')?.querySelector('input[name="idx"]')?.value ?? null;
      charts.push({ name, kind, diff, max, genre, key, keyMax: max ? `${key}|${max}` : null, idx });
    });

    return charts;
  }

  async function fetchPage(url, label) {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`${label} の取得に失敗しました (HTTP ${res.status})`);
    return res.text();
  }

  // 2fRATE と共通の配色（直線的な枠・光彩なし）。表示（ダーク／ライト）は 2fRATE と同じ保存先を見る（なければライト）
  const DARK = (() => { try { return localStorage.getItem('2frate-theme') === 'dark'; } catch { return false; } })();
  const T = DARK
    ? { bg: '#0E0B1F', panel: '#16122E', line: '#2E2858', ink: '#F2F0FF', sub: '#A9A3D6', accent: '#4DE1FF', onAccent: '#0E0B1F' }
    : { bg: '#F4F5F7', panel: '#E6E7EC', line: '#D5D6DE', ink: '#12101F', sub: '#55516E', accent: '#007A99', onAccent: '#F4F5F7' };
  const FONT = '"Noto Sans JP", "Hiragino Sans", "Yu Gothic", sans-serif';

  function createPanel() {
    document.getElementById('dxc-panel')?.remove();
    const panel = document.createElement('div');
    panel.id = 'dxc-panel';
    panel.style.cssText =
      'position:fixed;inset:0;z-index:99999;overflow:auto;' +
      `background:${T.bg};color:${T.ink};font:14px/1.6 ${FONT};padding:16px 14px 40px;`;
    const close = document.createElement('button');
    close.textContent = '閉じる';
    close.style.cssText = `float:right;font:inherit;font-weight:700;padding:5px 14px;border-radius:0;border:1px solid ${T.line};background:${T.bg};color:${T.ink};cursor:pointer;`;
    close.onclick = () => panel.remove();
    const status = document.createElement('p');
    const body = document.createElement('div');
    panel.append(close, status, body);
    document.body.appendChild(panel);
    return { body, status: (t) => { status.textContent = t; } };
  }

  function makeTable(head, rows) {
    const table = document.createElement('table');
    table.style.cssText = `border-collapse:collapse;font-size:13px;margin-bottom:12px;border:1px solid ${T.line};`;
    const tr0 = table.insertRow();
    head.forEach((t) => {
      const th = document.createElement('th');
      th.textContent = t;
      th.style.cssText = `background:${T.panel};color:${T.sub};border-bottom:1px solid ${T.line};padding:5px 10px;text-align:left;font-size:12px;`;
      tr0.appendChild(th);
    });
    rows.forEach((r) => {
      const tr = table.insertRow();
      r.forEach((v) => {
        const td = tr.insertCell();
        td.textContent = v;
        td.style.cssText = `border-top:1px solid ${T.line};padding:5px 10px;`;
      });
    });
    return table;
  }

  // ============================================================
  //  メイン処理
  // ============================================================

  if (location.hostname !== 'maimaidx.jp') {
    alert('maimaiでらっくすNET にログインした状態で実行してください。');
    return;
  }

  const ui = createPanel();

  try {
    // ---- 1. 全ジャンルページから「譜面 → ジャンル」の対応表を作る ----
    const genreOrder = [];               // ジャンルの並び順（最初に出てきた順）
    const genreByKey = new Map();        // キー → ジャンル名の集合
    const addGenre = (k, g) => {
      if (!k || !g) return;
      if (!genreByKey.has(k)) genreByKey.set(k, new Set());
      genreByKey.get(k).add(g);
    };

    for (let d = 0; d < DIFF_COUNT; d++) {
      ui.status(`ジャンル情報を取得中…（${d + 1}/${DIFF_COUNT}）`);
      const charts = parseCharts(await fetchPage(GENRE_URL(d), `ジャンルページ(diff=${d})`));
      for (const c of charts) {
        if (c.genre && !genreOrder.includes(c.genre)) genreOrder.push(c.genre);
        addGenre(c.key, c.genre);
        addGenre(c.keyMax, c.genre);
      }
      await sleep(WAIT_MS);
    }
    if (genreOrder.length === 0) throw new Error('ジャンル見出しを読み取れませんでした。');

    // 最大値つきのキーを優先し、ジャンルが1つに決まる場合だけ返す
    function lookupGenreIdx(c) {
      for (const k of [c.keyMax, c.key]) {
        const s = k && genreByKey.get(k);
        if (s && s.size === 1) return genreOrder.indexOf([...s][0]);
      }
      return null;
    }

    // ---- 2. レベル別ページを読み、段の境目を検出して定数を割り当てる ----
    const levelReports = [];
    const results = [];

    for (let n = LEVEL_FROM; n >= LEVEL_TO; n--) {
      const info = levelInfo(n);
      ui.status(`Lv${info.label} を解析中…`);
      const charts = parseCharts(await fetchPage(LEVEL_URL(n), `Lv${info.label}`));

      // 上から見て、ジャンルの順番が後戻りしたら次の段
      let group = 0;
      let prev = -1;
      const items = charts.map((c) => {
        const gi = lookupGenreIdx(c);
        if (gi === null) return { c, group: null }; // ジャンル不明（後で前後から判断）
        if (gi < prev) group++;
        prev = gi;
        return { c, group };
      });
      const groups = charts.length ? group + 1 : 0;

      // ジャンル不明の譜面：前後の譜面が同じ段ならその段に確定、違えば要確認
      items.forEach((it, i) => {
        if (it.group !== null) return;
        const before = items.slice(0, i).reverse().find((x) => x.group !== null)?.group ?? 0;
        const after = items.slice(i + 1).find((x) => x.group !== null)?.group ?? before;
        it.group = before;
        it.groupHi = after;
        it.unsure = before !== after;
      });

      let state;
      if (groups === info.steps) state = '確定';
      else if (groups < info.steps) state = '一部未確定';
      else state = 'エラー（段数が多すぎる）';
      levelReports.push([`Lv${info.label}`, charts.length, `${groups} / ${info.steps}`, state]);

      for (const it of items) {
        const gLo = it.group;
        const gHi = it.groupHi ?? it.group;
        let lo, hi;
        if (state === '確定') {
          lo = round1(info.min + gLo * 0.1);
          hi = round1(info.min + gHi * 0.1);
        } else if (groups < info.steps) {
          // 段を見落とした可能性がある場合でも、取りうる範囲は絞れる
          lo = round1(info.min + gLo * 0.1);
          hi = round1(info.max - (groups - 1 - gHi) * 0.1);
        } else {
          lo = info.min;
          hi = info.max;
        }
        results.push({ ...it.c, level: info.label, lo, hi, fixed: lo === hi });
      }

      if (n > LEVEL_TO) await sleep(WAIT_MS);
    }

    // ---- 3. 定数表(JSON)を作る ----
    // 同じキーの譜面が複数ある（同名の別曲）場合は、最大値つきのキーで書き出す
    const keyCount = new Map();
    results.forEach((r) => keyCount.set(r.key, (keyCount.get(r.key) ?? 0) + 1));

    const consts = {};
    const unresolved = [];
    for (const r of results) {
      if (!r.fixed || r.kind === '?') {
        unresolved.push(r);
        continue;
      }
      if (keyCount.get(r.key) > 1) {
        if (r.keyMax) consts[r.keyMax] = r.lo;
        else unresolved.push({ ...r, note: '同名曲で最大値なし' });
      } else {
        consts[r.key] = r.lo;
      }
    }

    // ---- 4. 結果表示 ----
    ui.status('解析完了');

    const summary = document.createElement('p');
    summary.style.cssText = 'font-size:16px;font-weight:bold;';
    summary.textContent =
      `${results.length} 譜面を解析：定数確定 ${Object.keys(consts).length} 譜面 / 未確定 ${unresolved.length} 譜面`;

    const genreLine = document.createElement('p');
    genreLine.style.cssText = `color:${T.sub};font-size:12px;`;
    genreLine.textContent = `ジャンル順：${genreOrder.join(' → ')}`;

    const blob = new Blob([JSON.stringify(consts, null, 1)], { type: 'application/json' });
    // ファイル名は最新バージョンから作る（例：maimai_consts_circleplus.json）。欄で直せる
    const versionName = await detectLatestVersion();
    const verBox = document.createElement('p');
    verBox.style.cssText = 'font-size:13px;margin:8px 0 4px;';
    const verLabel = document.createElement('label');
    verLabel.textContent = versionName ? `最新バージョン：${versionName}　ファイル名：maimai_consts_` : '最新バージョンを読み取れませんでした。ファイル名：maimai_consts_';
    const verInput = document.createElement('input');
    verInput.type = 'text';
    verInput.value = versionSlug(versionName);
    verInput.placeholder = '例：circleplus';
    verInput.style.cssText = 'font-size:13px;padding:2px 6px;width:140px;';
    verLabel.appendChild(verInput);
    verLabel.appendChild(document.createTextNode('.json'));
    verBox.appendChild(verLabel);
    const dl = document.createElement('a');
    dl.href = URL.createObjectURL(blob);
    const fileNameNow = () => `maimai_consts_${verInput.value.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'latest'}.json`;
    const syncName = () => { dl.download = fileNameNow(); dl.textContent = `集めたままの定数表（${dl.download}）をダウンロード`; };
    verInput.addEventListener('input', syncName);
    syncName();
    dl.style.cssText = `display:inline-block;margin:4px 0 16px;padding:8px 16px;font-size:15px;font-weight:bold;text-decoration:none;background:${T.accent};color:${T.onAccent};`;

    // 作業ページを開いて、集めた定数表を渡す（ダウンロードせずに OTOGE DB と比べて直せる）
    const toTool = document.createElement('button');
    toTool.type = 'button';
    toTool.textContent = 'OTOGE DB と比べて直す（作業ページを開く）';
    toTool.style.cssText = `display:inline-block;margin:4px 0 16px 8px;padding:8px 16px;font-size:15px;font-weight:bold;cursor:pointer;border:2px solid ${T.accent};background:transparent;color:${T.accent};`;
    const toolNote = document.createElement('span');
    toolNote.style.cssText = `margin-left:8px;font-size:12px;color:${T.sub};`;
    toTool.addEventListener('click', () => {
      const w = window.open(TOOL_URL, '_blank');
      if (!w) { toolNote.textContent = 'ポップアップがブロックされました。このページのポップアップを許可してから、もう一度押してください。'; return; }
      toolNote.textContent = '作業ページの準備を待っています…';
      let sent = false;
      const onReady = (e) => {
        if (e.origin !== TOOL_ORIGIN || e.source !== w || !e.data || e.data.type !== '2frate-tool-ready' || sent) return;
        sent = true;
        window.removeEventListener('message', onReady);
        w.postMessage({ type: '2frate-collected', consts, fileName: fileNameNow(), version: versionName }, TOOL_ORIGIN);
        toolNote.textContent = '作業ページに渡しました。作業ページで確認・修正してからダウンロードしてください。';
      };
      window.addEventListener('message', onReady);
      setTimeout(() => {
        if (sent) return;
        window.removeEventListener('message', onReady);
        toolNote.textContent = '作業ページから応答がありませんでした。定数表をダウンロードして、作業ページの「収集した定数表のファイルから」で読み込んでください。';
      }, 30000);
    });


    // ============================================================
    //  5. 仕上げ：OTOGE DB・公開中の表と突き合わせて、そのまま定数表と BPM の表を作る
    //     （作業ページ consts_tool.html と同じ扱い）
    //     ・今回集めた値を使う。集めていない譜面（Lv6 以下など）は公開中の表（前の表）の値を引き継ぐ
    //     ・削除された曲（OTOGE DB で削除扱いで、今回の収集にも1譜面も出てこない曲）は引き継がない
    //     ・どちらにもない譜面は OTOGE DB の値で足す（OTOGE DB は宴と削除日つきの曲を除く）
    //     ・BPM：OTOGE DB のメインの BPM → 公開中の BPM の表 → 打ち込んだ値 の順に上書き
    //     ・ジャケット：OTOGE DB（公式の楽曲リストの写し）から作り、OTOGE DB にない曲は公開中の表 → 公式の詳細ページ の順に補う
    // ============================================================
    const fin = document.createElement('div');
    fin.style.cssText = `margin:4px 0 20px;padding:12px 14px;border:2px solid ${T.accent};`;
    const finHead = document.createElement('h3');
    finHead.style.cssText = 'margin:0 0 6px;';
    finHead.textContent = '仕上げ（定数表・BPM の表・ジャケット対応表）';
    const finStatus = document.createElement('p');
    finStatus.style.cssText = `margin:0 0 8px;font-size:13px;color:${T.sub};`;
    finStatus.textContent = 'OTOGE DB と公開中の表を読み込み中…';
    const finBody = document.createElement('div');
    fin.append(finHead, finStatus, finBody);

    const OTOGE_URL = 'https://raw.githubusercontent.com/zvuc/otoge-db/master/maimai/data/music-ex.json';
    const OTOGE_DELETED_URL = 'https://raw.githubusercontent.com/zvuc/otoge-db/master/maimai/data/music-ex-deleted.json'; // 削除された曲の一覧
    const SITE = 'https://n4f1316.github.io/dxscore-tools/';
    const FIN_DIFFS = [['bas', 'BASIC'], ['adv', 'ADVANCED'], ['exp', 'EXPERT'], ['mas', 'MASTER'], ['remas', 'Re:MASTER']];
    const FIN_DIFF_NAMES = FIN_DIFFS.map(([, d]) => d);
    const getJson = async (url, optional) => {
      const r = await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
      if (optional && r.status === 404) return null;
      if (!r.ok) throw new Error(`${url} を読み込めませんでした（HTTP ${r.status}）`);
      return r.json();
    };
    const parseBpm = (raw) => {
      const t = String(raw ?? '').trim();
      if (!t) return null;
      const nums = (t.replace(/\*\d+/g, '').match(/\d+(?:\.\d+)?/g) || []).map(Number);
      if (!nums.length) return null;
      const paren = t.match(/\(([^)]*)\)/);
      const inParen = paren ? (paren[1].match(/\d+(?:\.\d+)?/g) || []).map(Number) : [];
      return inParen.length === 1 ? inParen[0] : nums[0];
    };
    const flattenBpm = (info) => {
      const out = {};
      const mainOf = (v) => (typeof v === 'number' ? v : v && typeof v.main === 'number' ? v.main : null);
      for (const [title, v] of Object.entries(info || {})) {
        if (Array.isArray(v)) { for (const x of v) { const m = mainOf(x); if (m) out[`${title}|${x.kind}|${x.masterMax ?? ''}`] = m; } }
        else { const m = mainOf(v); if (m) out[title] = m; }
      }
      return out;
    };
    const constOk = (v) => typeof v === 'number' && v > 0 && v < 16;
    const lookup = (t, title, kind, diff, max) => {
      const k = `${title}|${kind}|${diff}`;
      if (max != null && typeof t[`${k}|${max}`] === 'number') return t[`${k}|${max}`];
      return typeof t[k] === 'number' ? t[k] : undefined;
    };
    const edits = { consts: {}, bpm: {} }; // このパネルで打ち込んだ値（定数の null はその譜面を消す）
    let songs = null, prevTable = null, baseBpm = {}, F = null;
    let deletedTitles = new Set(); // OTOGE DB で削除扱いの曲
    const collectedTitles = new Set(results.map((r) => r.name)); // 今回の収集に出てきた曲（＝公式サイトに今ある曲）
    let jackets = {}, jacketNote = '', jacketMissing = [];

    // ---- ジャケット対応表（collect_jackets.js と同じ形） ----
    //   曲名 → 画像ファイル名。同じ曲名で画像が違う曲（同名の別曲）は、ジャンルと各譜面のレベルつきの候補の配列にする
    function buildJackets(list) {
      const LV = (song, prefix) => ['bas', 'adv', 'exp', 'mas', 'remas'].map((d) => song[`${prefix}lev_${d}`] ?? '');
      const byTitle = new Map();
      for (const song of list) {
        if (!song.title || !song.image_url || song.catcode === '宴会場') continue;
        if (!byTitle.has(song.title)) byTitle.set(song.title, []);
        byTitle.get(song.title).push({ img: song.image_url, genre: song.catcode ?? '', st: LV(song, ''), dx: LV(song, 'dx_') });
      }
      const map = {};
      for (const [title, v] of byTitle) map[title] = new Set(v.map((x) => x.img)).size === 1 ? v[0].img : v;
      return map;
    }
    // 楽曲の詳細ページから、ジャケット画像のファイル名を読む（見つからなければ null）
    async function jacketFromDetail(idx) {
      const doc = new DOMParser().parseFromString(await fetchPage(DETAIL_URL(idx), '楽曲の詳細ページ'), 'text/html');
      const src = doc.querySelector('img[src*="/img/Music/"]')?.getAttribute('src') ?? '';
      return src.match(/\/img\/Music\/([^/?#]+\.(?:png|jpg|webp))/i)?.[1] ?? null;
    }
    async function finJackets(prevJackets) {
      const map = buildJackets(songs);
      const fromOtoge = Object.keys(map).length;
      let kept = 0;
      for (const [t, v] of Object.entries(prevJackets || {})) if (!(t in map)) { map[t] = v; kept++; }
      // どちらにもない曲（追加されたばかりの新曲）は、公式の詳細ページを1曲ずつ見る
      const lack = new Map();
      for (const r of results) if (!(r.name in map) && !lack.has(r.name)) lack.set(r.name, r.idx);
      let found = 0, tried = 0;
      for (const [name, idx] of lack) {
        if (!idx || tried >= DETAIL_LIMIT) continue;
        if (tried) await sleep(WAIT_MS);
        tried++;
        finStatus.textContent = `新曲のジャケットを調べています…（${tried}/${Math.min(lack.size, DETAIL_LIMIT)}）`;
        try { const img = await jacketFromDetail(idx); if (img) { map[name] = img; found++; } } catch (err) { console.warn(name, err); }
      }
      jackets = map;
      jacketMissing = [...lack.keys()].filter((t) => !(t in map));
      jacketNote = `ジャケット：OTOGE DB から ${fromOtoge} 曲・前の表から ${kept} 曲・公式の詳細ページから ${found} 曲`;
    }

    function finCompute() {
      // OTOGE DB の譜面
      const charts = [];
      for (const s of songs) {
        if (s.catcode === '宴会場' || s.deleted_date) continue;
        for (const [pre, kind] of [['lev_', 'ST'], ['dx_lev_', 'DX']]) for (const [d, diff] of FIN_DIFFS) {
          const level = s[pre + d];
          if (!level) continue;
          const c = Number(s[pre + d + '_i']);
          const notes = Number(s[pre + d + '_notes']);
          charts.push({ title: s.title, kind, diff, level, c: s[pre + d + '_i'] && c > 0 && c < 16 ? round1(c) : null,
            max: Number.isInteger(notes) && notes > 0 ? notes * 3 : null });
        }
      }
      const kc = new Map();
      for (const x of charts) { const k = `${x.title}|${x.kind}|${x.diff}`; kc.set(k, (kc.get(k) || 0) + 1); }
      for (const x of charts) { const k = `${x.title}|${x.kind}|${x.diff}`; x.key = kc.get(k) > 1 ? (x.max == null ? null : `${k}|${x.max}`) : k; }
      const otoge = {};
      for (const x of charts) if (x.key && x.c != null) otoge[x.key] = x.c;
      // 今回集めた表 ＋ 前の表から引き継ぐ譜面
      const cur = { ...consts };
      const prevDiffer = [], carried = [], removed = [];
      for (const [k, v] of Object.entries(prevTable || {})) {
        if (typeof v !== 'number') continue;
        if (k in consts) { if (Math.abs(consts[k] - v) > 1e-9 && edits.consts[k] !== v) prevDiffer.push({ key: k, now: consts[k], prev: v }); continue; }
        const [title, kind, diff, mx] = k.split('|');
        if (lookup(consts, title, kind, diff, mx ? Number(mx) : null) !== undefined) continue;
        if (deletedTitles.has(title) && !collectedTitles.has(title)) { removed.push({ key: k, prev: v }); continue; } // 削除された曲は引き継がない
        cur[k] = v;
        if (lookup(otoge, title, kind, diff, mx ? Number(mx) : null) === undefined) carried.push({ key: k, prev: v });
      }
      // OTOGE DB と比べる
      const differ = [];
      for (const [k, v] of Object.entries(cur)) {
        const [title, kind, diff, mx] = k.split('|');
        const o = lookup(otoge, title, kind, diff, mx ? Number(mx) : null);
        if (o !== undefined && Math.abs(o - v) > 1e-9 && edits.consts[k] !== o) differ.push({ key: k, base: v, otoge: o });
      }
      const filled = { ...cur };
      const added = [];
      for (const x of charts) {
        if (!x.key || x.c == null || lookup(cur, x.title, x.kind, x.diff, x.max) !== undefined || x.key in filled) continue;
        filled[x.key] = x.c;
        added.push({ key: x.key, c: x.c, level: x.level });
      }
      for (const [k, v] of Object.entries(edits.consts)) { if (v === null) delete filled[k]; else filled[k] = v; }
      // BPM
      const tc = new Map();
      for (const s of songs) if (s.catcode !== '宴会場' && !s.deleted_date) tc.set(s.title, (tc.get(s.title) || 0) + 1);
      const bpmOtoge = {};
      for (const s of songs) {
        if (s.catcode === '宴会場' || s.deleted_date) continue;
        const pre = s.dx_lev_mas ? 'dx_lev_' : 'lev_';
        const n = Number(s[pre + 'mas_notes']);
        const bk = tc.get(s.title) > 1 ? `${s.title}|${pre === 'dx_lev_' ? 'DX' : 'ST'}|${Number.isInteger(n) ? n * 3 : ''}` : s.title;
        bpmOtoge[bk] = parseBpm(s.bpm);
      }
      const bpm = {};
      for (const [k, v] of Object.entries(bpmOtoge)) if (v) bpm[k] = v;
      Object.assign(bpm, baseBpm, edits.bpm);
      // 定数表にあるのに、上の OTOGE DB の一覧に出てこない曲（追加されたばかりの新曲や、削除日つきの曲）も BPM を確かめる
      const covered = new Set([...Object.keys(bpm), ...Object.keys(bpmOtoge)].map((k) => k.split('|')[0]));
      const extraTitles = [...new Set(Object.keys(filled).map((k) => k.split('|')[0]))].filter((t) => !covered.has(t));
      for (const t of extraTitles) { const v = parseBpm(songs.find((x) => x.title === t && x.catcode !== '宴会場')?.bpm); if (v) bpm[t] = v; }
      const bpmMissing = [...Object.keys(bpmOtoge), ...extraTitles].filter((k) => !bpm[k]);
      const bpmDiffer = Object.keys(baseBpm).filter((k) => bpmOtoge[k] && baseBpm[k] !== bpmOtoge[k] && edits.bpm[k] !== bpmOtoge[k])
        .map((k) => ({ key: k, base: baseBpm[k], otoge: bpmOtoge[k] }));
      F = { filled, bpm, prevDiffer, carried, removed, differ, added, bpmMissing, bpmDiffer };
    }

    // ---- 仕上げの表示 ----
    const showTitle = (t) => (t.trim() === '' ? '「　」（全角スペースの曲名）' : t);
    const keyLabel = (k) => { const p = k.split('|'); return p.length >= 3 ? `${showTitle(p[0])}　${p[1]} ${p[2]}${p[3] ? `（最大値 ${p[3]}）` : ''}` : showTitle(p[0]); };
    const bpmLabel = (k) => { const p = k.split('|'); return p.length === 3 ? `${showTitle(p[0])}（${p[1]}・MASTER の最大値 ${p[2]}）` : showTitle(k); };
    const btnCss = `font:inherit;font-size:12px;padding:2px 8px;cursor:pointer;border:1px solid ${T.line};background:${T.bg};color:${T.ink};`;
    function inputCell(value, placeholder, onSet) {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.placeholder = placeholder;
      inp.value = value ?? '';
      inp.style.cssText = `width:110px;font:inherit;font-size:13px;padding:2px 6px;border:${value != null && value !== '' ? 2 : 1}px solid ${value != null && value !== '' ? T.accent : T.line};background:${T.bg};color:${T.ink};`;
      inp.addEventListener('change', () => { if (onSet(inp.value.trim()) === false) inp.style.outline = '2px solid #C0303A'; });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      return inp;
    }
    const setConst = (k) => (t) => {
      if (t === '') delete edits.consts[k];
      else if (/^x$/i.test(t)) edits.consts[k] = null;
      else { const v = Number(t); if (!constOk(v)) return false; edits.consts[k] = round1(v); }
      finRender();
    };
    const setBpm = (k) => (t) => {
      if (t === '') delete edits.bpm[k];
      else { const v = parseBpm(t); if (!v) return false; edits.bpm[k] = v; }
      finRender();
    };
    const constEditVal = (k) => (k in edits.consts ? (edits.consts[k] === null ? 'x' : String(edits.consts[k])) : '');
    function section(title, note, head, rows) {
      const wrap = document.createElement('div');
      const h = document.createElement('h4');
      h.style.cssText = 'margin:14px 0 2px;';
      h.textContent = `${title}（${rows.length}）`;
      wrap.appendChild(h);
      if (note) { const p = document.createElement('p'); p.style.cssText = `margin:0 0 4px;font-size:12px;color:${T.sub};`; p.textContent = note; wrap.appendChild(p); }
      if (!rows.length) { const p = document.createElement('p'); p.style.cssText = `margin:0;font-size:12px;color:${T.sub};`; p.textContent = 'ありません。'; wrap.appendChild(p); return wrap; }
      const table = makeTable(head, rows.map((r) => r.map((c) => (c instanceof Node ? '' : c))));
      // 入力欄やボタンのセルを差し込む
      rows.forEach((r, i) => r.forEach((c, j) => { if (c instanceof Node) table.rows[i + 1].cells[j].appendChild(c); }));
      wrap.appendChild(table);
      return wrap;
    }
    const button = (label, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.style.cssText = btnCss; b.onclick = fn; return b; };

    function finRender() {
      finCompute();
      const hi = F.added.filter((a) => parseFloat(a.level) >= 7);
      const editN = Object.keys(edits.consts).length + Object.keys(edits.bpm).length;
      const dlConsts = document.createElement('a');
      const dlBpm = document.createElement('a');
      const dlCss = `display:inline-block;margin:6px 8px 6px 0;padding:8px 16px;font-size:15px;font-weight:bold;text-decoration:none;background:${T.accent};color:${T.onAccent};`;
      const consName = fileNameNow();
      dlConsts.href = URL.createObjectURL(new Blob([JSON.stringify(F.filled, null, 1) + '\n'], { type: 'application/json' }));
      dlConsts.download = consName;
      dlConsts.textContent = `定数表（${consName}・${Object.keys(F.filled).length} 譜面）をダウンロード`;
      dlConsts.style.cssText = dlCss;
      dlBpm.href = URL.createObjectURL(new Blob([JSON.stringify(F.bpm, null, 1) + '\n'], { type: 'application/json' }));
      dlBpm.download = 'maimai_song_info.json';
      dlBpm.textContent = `BPM の表（maimai_song_info.json・${Object.keys(F.bpm).length} 曲）をダウンロード`;
      dlBpm.style.cssText = dlCss;
      const dlJacket = document.createElement('a');
      dlJacket.href = URL.createObjectURL(new Blob([JSON.stringify(jackets, null, 1)], { type: 'application/json' }));
      dlJacket.download = 'maimai_jackets.json';
      dlJacket.textContent = `ジャケット対応表（maimai_jackets.json・${Object.keys(jackets).length} 曲）をダウンロード`;
      dlJacket.style.cssText = dlCss;
      const how = document.createElement('p');
      how.style.cssText = `margin:2px 0 6px;font-size:12px;color:${T.sub};`;
      how.textContent = '3つともダウンロードして、GitHub に「Add file」→「Upload files」で上書きします。'
        + '定数表と BPM の表は consts フォルダー、ジャケット対応表はリポジトリの一番上です。'
        + `下の入力欄に打ち込んだ値（${editN} 件）は、ダウンロードするファイルに入ります。定数は 0〜15.9 の数字、x でその譜面を消す、空で取り消し。BPM はメインの BPM を数字で。`;
      finBody.replaceChildren(
        dlConsts, dlBpm, dlJacket, how,
        section('前の表と値が違う譜面', '今回集めた値を使います。前の表で手で直していた値を残したいときは「前の表の値にする」。', ['譜面', '今回', '前の表', '打ち込む', ''],
          F.prevDiffer.map((x) => [keyLabel(x.key), String(x.now), String(x.prev), inputCell(constEditVal(x.key), String(x.now), setConst(x.key)),
            button('前の表の値にする', () => { edits.consts[x.key] = x.prev; finRender(); })])),
        section('前の表から引き継いだ譜面のうち、OTOGE DB にない譜面', '手で足した定数などです。前の表の値をそのまま使います。', ['譜面', '前の表', '打ち込む'],
          F.carried.map((x) => [keyLabel(x.key), String(x.prev), inputCell(constEditVal(x.key), String(x.prev), setConst(x.key))])),
        section('削除された曲として外した譜面', 'OTOGE DB で削除扱いになっていて、今回の収集にも出てこなかった曲です。残したいときだけ、定数を打ち込んでください。', ['譜面', '前の表', '打ち込む'],
          F.removed.map((x) => [keyLabel(x.key), String(x.prev), inputCell(constEditVal(x.key), '外す', setConst(x.key))])),
        section('OTOGE DB と値が違う譜面', '表の値を使います。OTOGE DB が正しいときは「OTOGE DB の値にする」。', ['譜面', '表', 'OTOGE DB', '打ち込む', ''],
          F.differ.map((x) => [keyLabel(x.key), String(x.base), String(x.otoge), inputCell(constEditVal(x.key), String(x.base), setConst(x.key)),
            button('OTOGE DB の値にする', () => { edits.consts[x.key] = x.otoge; finRender(); })])),
        section('OTOGE DB から足した Lv7 以上の譜面', '今回の収集で定数が決まらなかった譜面など。値がおかしいときだけ打ち込んでください。', ['譜面', 'Lv', 'OTOGE DB', '打ち込む'],
          hi.map((a) => [keyLabel(a.key), a.level, String(a.c), inputCell(constEditVal(a.key), String(a.c), setConst(a.key))])),
        section('BPM が違う曲', '公開中の BPM の表の値を使います。', ['曲', '表', 'OTOGE DB', '打ち込む', ''],
          F.bpmDiffer.map((x) => [bpmLabel(x.key), String(x.base), String(x.otoge), inputCell(edits.bpm[x.key] != null ? String(edits.bpm[x.key]) : '', String(x.base), setBpm(x.key)),
            button('OTOGE DB の値にする', () => { edits.bpm[x.key] = x.otoge; finRender(); })])),
        section('BPM がない曲', null, ['曲', 'BPM（打ち込む）'],
          F.bpmMissing.map((k) => [bpmLabel(k), inputCell(edits.bpm[k] != null ? String(edits.bpm[k]) : '', '例：180', setBpm(k))])),
        section('ジャケットが見つからない曲', '画像なしで表示されます。OTOGE DB に載ったあと、次に収集したときに自動で入ります。', ['曲'],
          jacketMissing.map((t) => [showTitle(t)])),
      );
      finStatus.textContent = `今回集めた ${Object.keys(consts).length} 譜面・前の表 ${prevTable ? Object.keys(prevTable).length + ' 譜面' : 'なし'}・OTOGE DB から足す ${F.added.length} 譜面／${jacketNote}／削除曲として外した ${F.removed.length} 譜面${deletedTitles.size ? '' : '（削除曲の一覧を読み込めなかったため、外していません）'}`;
    }

    // 読み込み（公開中の表は、今回のファイル名の表 → なければ今使っている日本版の表）
    (async () => {
      try {
        const [o, prev, info, prevJackets, deleted] = await Promise.all([
          getJson(OTOGE_URL),
          getJson(SITE + 'consts/' + fileNameNow(), true).then((x) => x ?? getJson(SITE + 'consts/maimai_consts_magical.json', true)),
          getJson(SITE + 'consts/maimai_song_info.json', true),
          getJson(SITE + 'maimai_jackets.json', true),
          getJson(OTOGE_DELETED_URL, true).catch((err) => { console.warn('削除曲の一覧を読み込めませんでした', err); return null; }),
        ]);
        if (!Array.isArray(o)) throw new Error('OTOGE DB のデータの形が想定と違います');
        songs = o; prevTable = prev && typeof prev === 'object' ? prev : null; baseBpm = flattenBpm(info);
        deletedTitles = new Set([...(Array.isArray(deleted) ? deleted : []), ...o.filter((x) => x.deleted_date)].map((x) => x.title));
        await finJackets(prevJackets);
        verInput.addEventListener('change', () => finRender()); // ファイル名を変えたら、ダウンロードの名前も変える
        finRender();
      } catch (err) {
        finStatus.style.color = '#C0303A';
        finStatus.textContent = `突き合わせのデータを読み込めませんでした（${err.message}）。下の「OTOGE DB と比べて直す（作業ページを開く）」を使ってください。ジャケット対応表は、公式サイト（maimai.sega.jp）で collect_jackets.js を実行して作れます。`;
        console.error(err);
      }
    })();

    const h1 = document.createElement('h3');
    h1.textContent = 'レベルごとの結果';
    const levelTable = makeTable(['レベル', '譜面数', '検出段数 / 理論段数', '状態'], levelReports);

    const h2 = document.createElement('h3');
    h2.textContent = '定数が確定しなかった譜面';
    const unresolvedTable = makeTable(
      ['レベル', '曲名', '譜面', '定数の範囲', '備考'],
      unresolved.map((r) => [
        r.level,
        r.name,
        `${r.kind} ${r.diff}`,
        r.lo === r.hi ? r.lo.toFixed(1) : `${r.lo.toFixed(1)}〜${r.hi.toFixed(1)}`,
        r.note ?? (r.kind === '?' ? '種別不明' : ''),
      ])
    );

    // 仕上げのパネルが本命。集めたままの表のダウンロードと作業ページへの受け渡しは、予備として下に置く
    const spare = document.createElement('details');
    spare.style.cssText = 'margin:0 0 16px;';
    const spareSum = document.createElement('summary');
    spareSum.textContent = '予備：集めたままの定数表・作業ページで直す';
    spareSum.style.cssText = `cursor:pointer;font-size:13px;color:${T.sub};`;
    spare.append(spareSum, dl, toTool, toolNote);
    ui.body.append(summary, genreLine, verBox, fin, spare, h1, levelTable, h2, unresolvedTable);
    console.log('定数表', consts);
    console.log('未確定の譜面', unresolved);
  } catch (e) {
    ui.status('エラー: ' + e.message);
    console.error(e);
  }
})();

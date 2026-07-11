/* ════════════════════════════════════════════════════════════════
   GHRSST MUR SST — Browser Backend (GitHub Pages 靜態版)
   原 Flask 後端 (app.py / sst_processor.py / timeseries.py) 之
   JavaScript 移植：攔截所有 /api/* fetch，改為瀏覽器直連
   NOAA CoastWatch ERDDAP（免認證）。
   Marine Environmental Research, Fisheries Research Institute, MOA
   ════════════════════════════════════════════════════════════════ */
(function () {
  "use strict";

  // ── Constants ─────────────────────────────────────────────
  const LON_MIN = 114.0, LON_MAX = 162.0;
  const LAT_MIN = 17.0, LAT_MAX = 56.0;
  const NATIVE_NY = 3900, NATIVE_NX = 4800; // MUR 0.01° AOI 尺寸
  const MAX_DAYS = 92;
  const FILL_ABS = 1e30;

  const ERDDAP_HOSTS = [
    "https://coastwatch.pfeg.noaa.gov/erddap/griddap",
    "https://upwell.pfeg.noaa.gov/erddap/griddap",
  ];

  const DATASETS = {
    mur: { id: "jplMURSST41", var: "analysed_sst", kind: "sst",
      name: "MUR SST v4.1（1km）", default_stride: 8 },
    oisst: { id: "ncdcOisst21Agg_LonPM180", var: "sst", kind: "sst",
      name: "NOAA OISST v2.1（25km，1981–今）", default_stride: 1 },
    blended: { id: "nesdisBLENDEDsstDNDaily", var: "analysed_sst", kind: "sst",
      name: "NOAA Geo-Polar Blended（5km）", default_stride: 2 },
    chl: { id: "erdMH1chla1day_R2022SQ", var: "chlor_a", kind: "chl",
      name: "MODIS Aqua 葉綠素-a 海洋水色（4km）", default_stride: 6,
      fallback_days: 60 },
    ssh: { id: "noaacwBLENDEDsshDaily", var: "sla", kind: "ssh",
      name: "SSH 海面高度距平 SLA（測高，25km）", default_stride: 1,
      hosts: ["https://coastwatch.noaa.gov/erddap/griddap"] },
    currents: { id: "noaacwBLENDEDNRTcurrentsDaily", var: "u_current,v_current",
      kind: "speed", name: "表面地轉流速（測高，25km）", default_stride: 1,
      hosts: ["https://coastwatch.noaa.gov/erddap/griddap"] },
    muranom: { id: "jplMURSST41anom1day", var: "sstAnom", kind: "anom",
      name: "MUR SST 距平（官方氣候基準，1km）", default_stride: 8 },
    dhw: { id: "NOAA_DHW", var: "CRW_DHW", kind: "dhw",
      name: "累積熱壓力 DHW（珊瑚熱壓力，5km）", default_stride: 1 },
  };
  const CHL_MIN = 0.5;

  // ── State（對應原 Flask in-memory State）──────────────────
  const S = {
    field: null,          // {lat,lon,data,ny,nx,date,filename,stats,stride}
    fronts: null,         // Uint8Array mask (ny*nx of field)
    frontsField: null,    // field the mask belongs to
    logs: [],
    maxPoints: 220000,
    downloadStatus: { active: false, progress: 0, message: "", completed: false, error: null, filename: null },
    frontsStatus: { active: false, completed: false, error: null },
    series: null,         // {dates:[], lat, lon, ny, nx, frames:[Float32Array], dataset}
    seriesStatus: { active: false, progress: 0, message: "", completed: false, error: null },
    coastline: null,
    dayCache: new Map(),  // `${dataset}_s${stride}_${date}` → grid | "404"
    transport: "auto",    // "auto"（先試 .nc）| "jsonp"（CORS 被擋後自動切換）
  };

  function log(msg) {
    const ts = new Date().toLocaleTimeString("zh-TW", { hour12: false });
    S.logs.push(`[${ts}] ${msg}`);
    if (S.logs.length > 500) S.logs.splice(0, S.logs.length - 500);
  }

  // ── Small numeric helpers ─────────────────────────────────
  function finiteStats(arr) {
    let mn = Infinity, mx = -Infinity, sum = 0, n = 0;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (Number.isFinite(v)) {
        if (v < mn) mn = v;
        if (v > mx) mx = v;
        sum += v; n++;
      }
    }
    if (!n) return { min: null, max: null, mean: null, n: 0 };
    return { min: round2(mn), max: round2(mx), mean: round2(sum / n), n };
  }
  function round2(v) { return Math.round(v * 100) / 100; }
  function round3(v) { return Math.round(v * 1000) / 1000; }
  function round4(v) { return Math.round(v * 10000) / 10000; }

  function nanPercentile(values, p, sampleMax = 200000) {
    // values: iterable of Float32Array frames or single array
    const pool = [];
    const push = (a) => {
      const step = Math.max(1, Math.floor(a.length / (sampleMax / (Array.isArray(values) ? values.length : 1))));
      for (let i = 0; i < a.length; i += step) if (Number.isFinite(a[i])) pool.push(a[i]);
    };
    if (Array.isArray(values)) values.forEach(push); else push(values);
    if (!pool.length) return NaN;
    pool.sort((x, y) => x - y);
    const idx = Math.min(pool.length - 1, Math.max(0, Math.round((p / 100) * (pool.length - 1))));
    return pool[idx];
  }

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // ── ERDDAP fetch & NetCDF parse ───────────────────────────
  function dayUrl(host, ds, date, stride) {
    const subset =
      `[(${date}T00:00:00Z):1:(${date}T23:59:59Z)]` +
      `[(${LAT_MIN}):${stride}:(${LAT_MAX})]` +
      `[(${LON_MIN}):${stride}:(${LON_MAX})]`;
    const q = ds.var.split(",").map(v => v + subset).join(",");
    return `${host}/${ds.id}.nc?${q}`;
  }

  function readVarAttrs(reader, name) {
    const v = reader.variables.find(x => x.name === name);
    const attrs = {};
    if (v) for (const a of v.attributes) attrs[a.name] = a.value;
    return attrs;
  }

  function cleanArray(raw, fill) {
    const out = new Float32Array(raw.length);
    let sum = 0, n = 0;
    for (let i = 0; i < raw.length; i++) {
      let v = Number(raw[i]);
      if (!Number.isFinite(v) || Math.abs(v) > FILL_ABS ||
          (fill != null && v === fill)) v = NaN;
      else { sum += v; n++; }
      out[i] = v;
    }
    // kelvin safety net（原 load_day 邏輯）
    if (n && sum / n > 200) for (let i = 0; i < out.length; i++) out[i] -= 273.15;
    return out;
  }

  function parseGridNc(arrayBuffer, varName) {
    const reader = new window.NetCDFReader(arrayBuffer);
    const names = reader.variables.map(v => v.name);
    const latName = names.includes("latitude") ? "latitude" : "lat";
    const lonName = names.includes("longitude") ? "longitude" : "lon";
    let lat = Array.from(reader.getDataVariable(latName), Number);
    const lon = Array.from(reader.getDataVariable(lonName), Number);
    const ny = lat.length, nx = lon.length;

    const readVar = (nm) => {
      const attrs = readVarAttrs(reader, nm);
      const fill = attrs._FillValue != null ? Number(attrs._FillValue) : null;
      const raw = reader.getDataVariable(nm);
      let arr = cleanArray(raw, fill);
      if (arr.length > ny * nx) arr = arr.subarray(0, ny * nx); // 取請求日（第一個時間步）
      return arr;
    };

    if (names.includes("u_current") && names.includes("v_current")) {
      let u = readVar("u_current"), v = readVar("v_current");
      if (lat[0] > lat[lat.length - 1]) {
        lat = lat.slice().reverse();
        u = flipRows(u, ny, nx); v = flipRows(v, ny, nx);
      }
      return { lat, lon, u, v, ny, nx };
    }

    let pick = varName && names.includes(varName) ? varName : null;
    if (!pick) {
      for (const c of ["analysed_sst", "sst", "chlor_a", "sla", "sstAnom", "CRW_DHW"])
        if (names.includes(c)) { pick = c; break; }
    }
    if (!pick) {
      const v = reader.variables.find(v =>
        v.dimensions.length >= 2 && !["latitude", "longitude", "lat", "lon", "time"].includes(v.name));
      pick = v && v.name;
    }
    if (!pick) throw new Error("NetCDF 內找不到資料變數");
    let arr = readVar(pick);
    if (lat[0] > lat[lat.length - 1]) {
      lat = lat.slice().reverse();
      arr = flipRows(arr, ny, nx);
    }
    return { lat, lon, data: arr, ny, nx };
  }

  function flipRows(arr, ny, nx) {
    const out = new Float32Array(arr.length);
    for (let i = 0; i < ny; i++) out.set(arr.subarray(i * nx, (i + 1) * nx), (ny - 1 - i) * nx);
    return out;
  }

  // ── 傳輸層 ──
  // 優先 .nc 二進位（快、小）；若瀏覽器跨域被擋（CORS），自動退到
  // ERDDAP 官方支援的 JSONP（.json + &.jsonp=callback，不受 CORS 限制）。
  const FETCH_TIMEOUT_MS = 120000;

  function fetchWithTimeout(url, ms = FETCH_TIMEOUT_MS) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    return fetch(url, { signal: ctl.signal }).finally(() => clearTimeout(t));
  }

  function isNetworkErr(e) {
    return e && (e.name === "TypeError" || e.name === "AbortError" ||
      /Failed to fetch|NetworkError|CORS|abort/i.test(e.message || ""));
  }

  function jsonp(url, timeoutMs = 300000) {
    return new Promise((resolve, reject) => {
      const cb = "__erddap_cb_" + Math.random().toString(36).slice(2);
      const s = document.createElement("script");
      const t = setTimeout(() => { cleanup(); reject(new Error("JSONP 逾時")); }, timeoutMs);
      function cleanup() { clearTimeout(t); try { delete window[cb]; } catch (_) {} s.remove(); }
      window[cb] = (data) => { cleanup(); resolve(data); };
      s.onerror = () => { cleanup(); reject(new Error("JSONP 載入失敗（404 或網路阻擋）")); };
      s.src = url + (url.includes("?") ? "&" : "?") + ".jsonp=" + cb;
      document.head.appendChild(s);
    });
  }

  function jsonDayUrl(host, ds, date, stride) {
    const subset =
      `[(${date}T00:00:00Z):1:(${date}T23:59:59Z)]` +
      `[(${LAT_MIN}):${stride}:(${LAT_MAX})]` +
      `[(${LON_MIN}):${stride}:(${LON_MAX})]`;
    const q = ds.var.split(",").map(v => v + subset).join(",");
    return `${host}/${ds.id}.json?${q}`;
  }

  function tableToGrid(tbl, ds) {
    const cols = tbl.table.columnNames, rows = tbl.table.rows;
    if (!rows || !rows.length) throw new Error("JSONP 回應無資料列");
    const iT = cols.indexOf("time");
    const iLa = cols.indexOf("latitude") >= 0 ? cols.indexOf("latitude") : cols.indexOf("lat");
    const iLo = cols.indexOf("longitude") >= 0 ? cols.indexOf("longitude") : cols.indexOf("lon");
    const varIdx = cols.map((_, k) => k).filter(k => ![iT, iLa, iLo].includes(k));
    const t0 = iT >= 0 ? rows[0][iT] : null;
    const latIdx = new Map(), lonIdx = new Map();
    const lats = [], lons = [];
    for (const r of rows) {
      if (t0 != null && r[iT] !== t0) continue;
      const la = Number(r[iLa]), lo = Number(r[iLo]);
      if (!latIdx.has(la)) { latIdx.set(la, lats.length); lats.push(la); }
      if (!lonIdx.has(lo)) { lonIdx.set(lo, lons.length); lons.push(lo); }
    }
    const ny = lats.length, nx = lons.length;
    const bufs = varIdx.map(() => {
      const a = new Float32Array(ny * nx); a.fill(NaN); return a;
    });
    const sums = varIdx.map(() => 0), cnts = varIdx.map(() => 0);
    for (const r of rows) {
      if (t0 != null && r[iT] !== t0) continue;
      const i = latIdx.get(Number(r[iLa])), j = lonIdx.get(Number(r[iLo]));
      for (let v = 0; v < varIdx.length; v++) {
        let x = r[varIdx[v]];
        x = x == null ? NaN : Number(x);
        bufs[v][i * nx + j] = x;
        if (Number.isFinite(x)) { sums[v] += x; cnts[v]++; }
      }
    }
    // kelvin safety net
    for (let v = 0; v < bufs.length; v++)
      if (cnts[v] && sums[v] / cnts[v] > 200)
        for (let k = 0; k < bufs[v].length; k++) bufs[v][k] -= 273.15;
    // lat 需遞增
    let latArr = lats, flip = lats.length > 1 && lats[0] > lats[lats.length - 1];
    if (flip) {
      latArr = lats.slice().reverse();
      for (let v = 0; v < bufs.length; v++) bufs[v] = flipRows(bufs[v], ny, nx);
    }
    const isCur = cols.includes("u_current") && cols.includes("v_current");
    if (isCur) {
      const iu = varIdx.indexOf(cols.indexOf("u_current"));
      const iv = varIdx.indexOf(cols.indexOf("v_current"));
      return { lat: latArr, lon: lons, u: bufs[iu], v: bufs[iv], ny, nx };
    }
    return { lat: latArr, lon: lons, data: bufs[0], ny, nx };
  }

  async function fetchDay(date, stride, dataset, progressCb) {
    const ds = DATASETS[dataset];
    const key = `${dataset}_s${stride}_${date}`;
    const cached = S.dayCache.get(key);
    if (cached) return cached === "404" ? null : cached;
    let lastErr = null, sawNetworkErr = false;
    for (const host of (ds.hosts || ERDDAP_HOSTS)) {
      const hostShort = host.replace(/^https:\/\//, "").split("/")[0];
      // 1) .nc 二進位（CORS 可用時）
      if (S.transport !== "jsonp") {
        try {
          if (progressCb) log(`  ↳ 讀取 ${date}（${hostShort}, .nc）…`);
          const r = await fetchWithTimeout(dayUrl(host, ds, date, stride));
          if (r.status === 404) { lastErr = "404（該日資料尚未發布）"; continue; }
          if (!r.ok) { lastErr = `${r.status} ${r.statusText}`; continue; }
          const buf = await readBodyWithProgress(r, progressCb);
          const grid = parseGridNc(buf, ds.var);
          grid.date = date; grid.dataset = dataset; grid.stride = stride;
          if (S.dayCache.size > 260) S.dayCache.clear();
          S.dayCache.set(key, grid);
          return grid;
        } catch (e) {
          lastErr = e.message || String(e);
          if (isNetworkErr(e)) sawNetworkErr = true;
          else continue; // 非網路錯誤（如解析失敗）→ 試下一個 host 的 .nc
        }
      }
      // 2) JSONP（跨域被擋時的官方後備通道）
      try {
        if (progressCb) log(`  ↳ 讀取 ${date}（${hostShort}, JSONP）…`);
        const tbl = await jsonp(jsonDayUrl(host, ds, date, stride));
        const grid = tableToGrid(tbl, ds);
        grid.date = date; grid.dataset = dataset; grid.stride = stride;
        if (S.transport !== "jsonp") {
          S.transport = "jsonp";
          log("🔀 偵測到瀏覽器跨域限制（CORS），已自動切換為 ERDDAP JSONP 傳輸");
        }
        if (S.dayCache.size > 260) S.dayCache.clear();
        S.dayCache.set(key, grid);
        return grid;
      } catch (e) {
        lastErr = e.message || String(e);
      }
    }
    if (lastErr && lastErr.startsWith("404")) S.dayCache.set(key, "404");
    log(`  ⚠️ ${DATASETS[dataset].name} ${date}：${lastErr}` +
      (sawNetworkErr ? "（若持續發生，可能為機關網路阻擋 NOAA 網域）" : ""));
    return null;
  }

  async function readBodyWithProgress(resp, progressCb) {
    if (!resp.body || !progressCb) return resp.arrayBuffer();
    const total = parseInt(resp.headers.get("content-length") || "0", 10);
    const reader = resp.body.getReader();
    const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      if (total) progressCb(got / total * 100);
    }
    const out = new Uint8Array(got);
    let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
    return out.buffer;
  }

  async function fetchDayFallback(date, stride, dataset, maxBack) {
    const fb = maxBack != null ? maxBack : (DATASETS[dataset].fallback_days ?? 7);
    const d0 = new Date(date + "T00:00:00Z");
    for (let k = 0; k <= fb; k++) {
      const d = new Date(d0); d.setUTCDate(d.getUTCDate() - k);
      const ds = d.toISOString().slice(0, 10);
      const g = await fetchDay(ds, stride, dataset);
      if (g) {
        if (k > 0) log(`ℹ️ ${dataset} ${date} 尚未發布，改用最新可用日期 ${ds}`);
        return g;
      }
    }
    return null;
  }

  // ── Field payload（原 SSTField.to_payload）────────────────
  function strideForMaxPoints(mp) {
    return Math.max(1, Math.ceil(Math.sqrt((NATIVE_NY * NATIVE_NX) / mp)));
  }

  function gridToPayload(g, maxPoints) {
    const total = g.ny * g.nx;
    const factor = Math.max(1, Math.ceil(Math.sqrt(total / maxPoints)));
    const ny2 = Math.ceil(g.ny / factor), nx2 = Math.ceil(g.nx / factor);
    const values = new Array(ny2);
    for (let i = 0; i < ny2; i++) {
      const row = new Array(nx2);
      const base = (i * factor) * g.nx;
      for (let j = 0; j < nx2; j++) {
        const v = g.data[base + j * factor];
        row[j] = Number.isFinite(v) ? round2(v) : null;
      }
      values[i] = row;
    }
    const lat = [], lon = [];
    for (let i = 0; i < ny2; i++) lat.push(round4(g.lat[i * factor]));
    for (let j = 0; j < nx2; j++) lon.push(round4(g.lon[j * factor]));
    return {
      lon, lat, values, date: g.date, filename: g.filename || `MUR_ERDDAP_${g.date}.nc`,
      shape: [ny2, nx2], factor: g.stride * factor,
      stats: g.stats || finiteStats(g.data),
    };
  }

  // ── Cayula-Cornillon（sst_processor.py 移植）──────────────
  function cohesion(cls, ny, nx) {
    let same0 = 0, tot0 = 0, same1 = 0, tot1 = 0;
    for (let i = 0; i < ny; i++) {
      for (let j = 0; j < nx; j++) {
        const a = cls[i * nx + j];
        if (a < 0) continue;
        if (j + 1 < nx) {
          const b = cls[i * nx + j + 1];
          if (b >= 0) {
            if (a === 0 || b === 0) { tot0++; if (a === 0 && b === 0) same0++; }
            if (a === 1 || b === 1) { tot1++; if (a === 1 && b === 1) same1++; }
          }
        }
        if (i + 1 < ny) {
          const b = cls[(i + 1) * nx + j];
          if (b >= 0) {
            if (a === 0 || b === 0) { tot0++; if (a === 0 && b === 0) same0++; }
            if (a === 1 || b === 1) { tot1++; if (a === 1 && b === 1) same1++; }
          }
        }
      }
    }
    return [tot0 ? same0 / tot0 : 0, tot1 ? same1 / tot1 : 0];
  }

  function sobelMag(patch, finite, ny, nx) {
    const g = new Float32Array(ny * nx);
    const at = (i, j) => {
      i = Math.max(0, Math.min(ny - 1, i)); j = Math.max(0, Math.min(nx - 1, j));
      return finite[i * nx + j] ? patch[i * nx + j] : 0;
    };
    for (let i = 0; i < ny; i++) {
      for (let j = 0; j < nx; j++) {
        const gr = (at(i + 1, j - 1) + 2 * at(i + 1, j) + at(i + 1, j + 1))
                 - (at(i - 1, j - 1) + 2 * at(i - 1, j) + at(i - 1, j + 1));
        const gc = (at(i - 1, j + 1) + 2 * at(i, j + 1) + at(i + 1, j + 1))
                 - (at(i - 1, j - 1) + 2 * at(i, j - 1) + at(i + 1, j - 1));
        g[i * nx + j] = Math.hypot(gr, gc);
      }
    }
    return g;
  }

  async function cayulaCornillon(data, ny, nx, opts = {}) {
    const window_ = opts.window || 24, overlap = opts.overlap ?? 0.5;
    const threshold = opts.threshold ?? 2.0, pctEdge = opts.pct_edge ?? 0.5;
    const cohesionMin = opts.cohesion_min ?? 0.90;
    const step = Math.max(1, Math.floor(window_ * (1 - overlap)));
    const front = new Float32Array(ny * nx);
    let wcount = 0;

    for (let r0 = 0; r0 < ny - window_; r0 += step) {
      for (let c0 = 0; c0 < nx - window_; c0 += step) {
        if (++wcount % 40 === 0) await sleep(0); // 讓出主執行緒
        const W = window_;
        const patch = new Float32Array(W * W);
        const finite = new Uint8Array(W * W);
        const valid = [];
        for (let i = 0; i < W; i++) {
          for (let j = 0; j < W; j++) {
            const v = data[(r0 + i) * nx + (c0 + j)];
            patch[i * W + j] = v;
            if (Number.isFinite(v)) { finite[i * W + j] = 1; valid.push(v); }
          }
        }
        if (valid.length < W * W * pctEdge) continue;
        let sum = 0; for (const v of valid) sum += v;
        const mean = sum / valid.length;
        let sq = 0, vmin = Infinity, vmax = -Infinity;
        for (const v of valid) { sq += (v - mean) ** 2; if (v < vmin) vmin = v; if (v > vmax) vmax = v; }
        if (Math.sqrt(sq / valid.length) < threshold) continue;
        if (vmax - vmin < 0.5) continue;

        // Otsu 直方圖最佳分割
        const BINS = 32;
        const hist = new Float64Array(BINS);
        const binW = (vmax - vmin) / BINS || 1;
        for (const v of valid) {
          let b = Math.floor((v - vmin) / binW);
          if (b >= BINS) b = BINS - 1;
          hist[b]++;
        }
        const totalH = valid.length;
        let muTotal = 0;
        for (let b = 0; b < BINS; b++) muTotal += hist[b] * (vmin + (b + 0.5) * binW);
        let w0 = 0, mu0sum = 0, bestVar = 0, bestT = vmin;
        for (let b = 1; b < BINS; b++) {
          w0 += hist[b - 1];
          mu0sum += hist[b - 1] * (vmin + (b - 0.5) * binW);
          const w1 = totalH - w0;
          if (w0 === 0 || w1 === 0) continue;
          const mu0 = mu0sum / w0, mu1 = (muTotal - mu0sum) / w1;
          const va = w0 * w1 * (mu0 - mu1) ** 2;
          if (va > bestVar) { bestVar = va; bestT = vmin + b * binW; }
        }

        // Cohesion 檢驗
        const cls = new Int8Array(W * W).fill(-1);
        for (let k = 0; k < W * W; k++) {
          if (finite[k]) cls[k] = patch[k] < bestT ? 0 : 1;
        }
        const [c1, c2] = cohesion(cls, W, W);
        if (c1 < cohesionMin || c2 < cohesionMin) continue;

        // 邊界像素（4-鄰域類別變化）
        const boundary = new Uint8Array(W * W);
        for (let i = 0; i < W; i++) {
          for (let j = 0; j < W - 1; j++) {
            const a = cls[i * W + j], b = cls[i * W + j + 1];
            if (a >= 0 && b >= 0 && a !== b) { boundary[i * W + j] = 1; boundary[i * W + j + 1] = 1; }
          }
        }
        for (let i = 0; i < W - 1; i++) {
          for (let j = 0; j < W; j++) {
            const a = cls[i * W + j], b = cls[(i + 1) * W + j];
            if (a >= 0 && b >= 0 && a !== b) { boundary[i * W + j] = 1; boundary[(i + 1) * W + j] = 1; }
          }
        }
        // Sobel 高梯度過濾
        const edge = sobelMag(patch, finite, W, W);
        let esum = 0, en = 0;
        for (let k = 0; k < W * W; k++) if (finite[k]) { esum += edge[k]; en++; }
        if (en > 0) {
          const emean = esum / en;
          let esq = 0;
          for (let k = 0; k < W * W; k++) if (finite[k]) esq += (edge[k] - emean) ** 2;
          const ethr = emean + 0.5 * Math.sqrt(esq / en);
          for (let k = 0; k < W * W; k++) if (boundary[k] && edge[k] <= ethr) boundary[k] = 0;
        }
        for (let i = 0; i < W; i++)
          for (let j = 0; j < W; j++)
            if (boundary[i * W + j]) front[(r0 + i) * nx + (c0 + j)] += 1;
      }
    }
    let fmax = 0;
    for (let k = 0; k < front.length; k++) if (front[k] > fmax) fmax = front[k];
    const mask = new Uint8Array(ny * nx);
    if (fmax > 0) {
      const thr = 0.15 * fmax;
      for (let k = 0; k < front.length; k++) mask[k] = front[k] > thr ? 1 : 0;
    }
    return mask;
  }

  function removeSmallFronts(mask, ny, nx, minPixels = 12) {
    const out = new Uint8Array(ny * nx);
    const seen = new Uint8Array(ny * nx);
    const stack = [];
    for (let s = 0; s < ny * nx; s++) {
      if (!mask[s] || seen[s]) continue;
      const comp = [];
      stack.length = 0; stack.push(s); seen[s] = 1;
      while (stack.length) {
        const p = stack.pop(); comp.push(p);
        const pi = Math.floor(p / nx), pj = p % nx;
        for (let di = -1; di <= 1; di++) {
          for (let dj = -1; dj <= 1; dj++) {
            const qi = pi + di, qj = pj + dj;
            if (qi < 0 || qi >= ny || qj < 0 || qj >= nx) continue;
            const q = qi * nx + qj;
            if (mask[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
          }
        }
      }
      if (comp.length >= minPixels) for (const p of comp) out[p] = 1;
    }
    return out;
  }

  async function detectFronts(field) {
    const { ny, nx } = field;
    const factor = Math.max(1, Math.floor(Math.max(ny, nx) / 500));
    let data = field.data, dny = ny, dnx = nx;
    if (factor > 1) {
      log(`  ↳ 降採樣 1/${factor}`);
      dny = Math.ceil(ny / factor); dnx = Math.ceil(nx / factor);
      data = new Float32Array(dny * dnx);
      for (let i = 0; i < dny; i++)
        for (let j = 0; j < dnx; j++)
          data[i * dnx + j] = field.data[(i * factor) * nx + j * factor];
    }
    log(`  ↳ 偵測網格：${dny}×${dnx}`);
    let mask = await cayulaCornillon(data, dny, dnx, {});
    mask = removeSmallFronts(mask, dny, dnx, 12);
    let full = mask;
    if (factor > 1) { // 最近鄰放大回原網格
      full = new Uint8Array(ny * nx);
      for (let i = 0; i < ny; i++) {
        const si = Math.min(dny - 1, Math.floor(i / factor));
        for (let j = 0; j < nx; j++)
          full[i * nx + j] = mask[si * dnx + Math.min(dnx - 1, Math.floor(j / factor))];
      }
    }
    let cnt = 0; for (let k = 0; k < full.length; k++) cnt += full[k];
    log(`  ↳ 完成，front 像素：${cnt}/${full.length} (${(cnt / full.length * 100).toFixed(1)}%)`);
    return full;
  }

  // ── Transect（timeseries.py 移植）─────────────────────────
  const EARTH_R = 6371.0088;
  function haversine(lat1, lon1, lat2, lon2) {
    const p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180;
    const dp = p2 - p1, dl = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * EARTH_R * Math.asin(Math.sqrt(a));
  }
  function fracIndex(coordArr, v) {
    const n = coordArr.length;
    if (v <= coordArr[0]) return 0;
    if (v >= coordArr[n - 1]) return n - 1;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (coordArr[m] <= v) lo = m; else hi = m; }
    return lo + (v - coordArr[lo]) / (coordArr[hi] - coordArr[lo]);
  }
  function bilinear(latArr, lonArr, data, ny, nx, lats, lons) {
    const out = new Float64Array(lats.length);
    for (let k = 0; k < lats.length; k++) {
      const fi = fracIndex(latArr, lats[k]), fj = fracIndex(lonArr, lons[k]);
      const i0 = Math.min(ny - 2, Math.max(0, Math.floor(fi)));
      const j0 = Math.min(nx - 2, Math.max(0, Math.floor(fj)));
      const di = fi - i0, dj = fj - j0;
      const q00 = data[i0 * nx + j0], q01 = data[i0 * nx + j0 + 1];
      const q10 = data[(i0 + 1) * nx + j0], q11 = data[(i0 + 1) * nx + j0 + 1];
      let v = q00 * (1 - di) * (1 - dj) + q01 * (1 - di) * dj + q10 * di * (1 - dj) + q11 * di * dj;
      if (!Number.isFinite(v)) { // 最近鄰後備
        const ni = Math.min(ny - 1, Math.max(0, Math.round(fi)));
        const nj = Math.min(nx - 1, Math.max(0, Math.round(fj)));
        v = data[ni * nx + nj];
      }
      out[k] = v;
    }
    return out;
  }
  function transect(latArr, lonArr, data, ny, nx, lat1, lon1, lat2, lon2, n = 300) {
    n = Math.max(10, Math.min(2000, n | 0));
    const lats = [], lons = [];
    for (let k = 0; k < n; k++) {
      lats.push(lat1 + (lat2 - lat1) * k / (n - 1));
      lons.push(lon1 + (lon2 - lon1) * k / (n - 1));
    }
    const vals = bilinear(latArr, lonArr, data, ny, nx, lats, lons);
    const dist = [0];
    for (let k = 1; k < n; k++)
      dist.push(dist[k - 1] + haversine(lats[k - 1], lons[k - 1], lats[k], lons[k]));
    // np.gradient 等價（不等距中央差分）
    const grad = new Array(n).fill(NaN);
    let okCount = 0; for (const v of vals) if (Number.isFinite(v)) okCount++;
    if (okCount >= 3) {
      for (let k = 0; k < n; k++) {
        if (k === 0) grad[k] = (vals[1] - vals[0]) / (dist[1] - dist[0]);
        else if (k === n - 1) grad[k] = (vals[k] - vals[k - 1]) / (dist[k] - dist[k - 1]);
        else {
          const hs = dist[k] - dist[k - 1], hd = dist[k + 1] - dist[k];
          grad[k] = (vals[k + 1] * hs * hs - vals[k - 1] * hd * hd + vals[k] * (hd * hd - hs * hs))
                    / (hs * hd * (hd + hs));
        }
      }
    }
    let imax = 0, gmax = -Infinity;
    for (let k = 0; k < n; k++) {
      const a = Math.abs(grad[k]);
      if (Number.isFinite(a) && a > gmax) { gmax = a; imax = k; }
    }
    return {
      dist_km: dist.map(d => round2(d)),
      lats: lats.map(round4), lons: lons.map(round4),
      values: Array.from(vals, v => Number.isFinite(v) ? round3(v) : null),
      grad: grad.map(g => Number.isFinite(g) ? round4(g) : null),
      total_km: Math.round(dist[n - 1] * 10) / 10,
      max_grad: Number.isFinite(gmax) && gmax >= 0 ? round4(gmax) : null,
      max_grad_at: { km: Math.round(dist[imax] * 10) / 10, lat: round4(lats[imax]), lon: round4(lons[imax]) },
    };
  }

  // ── Series（SeriesStack 移植）─────────────────────────────
  function dateRange(start, end) {
    let d0 = new Date(start + "T00:00:00Z"), d1 = new Date(end + "T00:00:00Z");
    if (isNaN(d0) || isNaN(d1)) throw new Error("日期格式錯誤");
    if (d1 < d0) [d0, d1] = [d1, d0];
    const n = Math.round((d1 - d0) / 86400000) + 1;
    if (n > MAX_DAYS) throw new Error(`日期區間過長（${n} 天），上限 ${MAX_DAYS} 天`);
    const out = [];
    for (let k = 0; k < n; k++) {
      const d = new Date(d0); d.setUTCDate(d.getUTCDate() + k);
      out.push(d.toISOString().slice(0, 10));
    }
    return out;
  }

  function seriesAnomaly(stk, i, baseline) {
    if (stk.frames.length < 2) throw new Error("至少需要 2 天資料才能計算距平");
    const N = stk.ny * stk.nx;
    const base = new Float32Array(N), cnt = new Uint16Array(N);
    const idxs = [];
    if (i === 0) { for (let t = 1; t < stk.frames.length; t++) idxs.push(t); }
    else { for (let t = Math.max(0, i - baseline); t < i; t++) idxs.push(t); }
    for (const t of idxs) {
      const f = stk.frames[t];
      for (let k = 0; k < N; k++) {
        const v = f[k];
        if (Number.isFinite(v)) { base[k] += v; cnt[k]++; }
      }
    }
    const out = new Float32Array(N);
    const cur = stk.frames[i];
    for (let k = 0; k < N; k++)
      out[k] = cnt[k] ? cur[k] - base[k] / cnt[k] : NaN;
    return out;
  }

  function frameArray(stk, i, anomaly, baseline) {
    return anomaly ? seriesAnomaly(stk, i, baseline) : stk.frames[i];
  }

  function framePayload(stk, i, anomaly, baseline) {
    const arr = frameArray(stk, i, anomaly, baseline);
    const ny = stk.ny, nx = stk.nx;
    const values = new Array(ny);
    for (let r = 0; r < ny; r++) {
      const row = new Array(nx);
      for (let c = 0; c < nx; c++) {
        const v = arr[r * nx + c];
        row[c] = Number.isFinite(v) ? round2(v) : null;
      }
      values[r] = row;
    }
    return {
      lon: Array.from(stk.lon, round4), lat: Array.from(stk.lat, round4),
      values, date: stk.dates[i], index: i, nframes: stk.dates.length,
      anomaly: !!anomaly, dataset: stk.dataset,
      kind: DATASETS[stk.dataset]?.kind || "sst",
      dataset_name: DATASETS[stk.dataset]?.name || stk.dataset,
      stats: finiteStats(arr),
    };
  }

  // ── Stations（localStorage 版）────────────────────────────
  const ST_KEY = "fri_sst_stations";
  function loadStations() {
    try { return JSON.parse(localStorage.getItem(ST_KEY) || "[]"); }
    catch (_) { return []; }
  }
  function saveStations(sts) { localStorage.setItem(ST_KEY, JSON.stringify(sts)); }

  async function fetchPointSeries(lat, lon, days) {
    const end = new Date();
    const start = new Date(end); start.setUTCDate(start.getUTCDate() - (days + 2));
    const q = `.json?analysed_sst[(${start.toISOString().slice(0, 10)}T09:00:00Z):1:(${end.toISOString().slice(0, 10)}T09:00:00Z)][(${lat}):1:(${lat})][(${lon}):1:(${lon})]`;
    let lastErr = null;
    for (const host of ERDDAP_HOSTS) {
      try {
        let tbl;
        if (S.transport === "jsonp") {
          tbl = await jsonp(`${host}/jplMURSST41${q}`);
        } else {
          try {
            const r = await fetchWithTimeout(`${host}/jplMURSST41${q}`);
            if (!r.ok) { lastErr = `${r.status}`; continue; }
            tbl = await r.json();
          } catch (e) {
            if (!isNetworkErr(e)) throw e;
            tbl = await jsonp(`${host}/jplMURSST41${q}`); // CORS 後備
            S.transport = "jsonp";
          }
        }
        const rows = tbl.table.rows;
        const dates = [], values = [];
        for (const row of rows) {
          dates.push(String(row[0]).slice(0, 10));
          let v = row[3];
          if (v == null) values.push(null);
          else { v = Number(v); values.push(round2(v > 200 ? v - 273.15 : v)); }
        }
        return { dates, values };
      } catch (e) { lastErr = e.message; }
    }
    throw new Error(`ERDDAP 查詢失敗：${lastErr}`);
  }

  function evaluateAlerts(station, series) {
    let latestDate = null, latestVal = null;
    for (let k = series.dates.length - 1; k >= 0; k--) {
      if (series.values[k] != null) { latestDate = series.dates[k]; latestVal = series.values[k]; break; }
    }
    const alerts = [];
    if (latestVal != null) {
      if (station.t_high != null && latestVal >= station.t_high)
        alerts.push(`高溫警報：${latestVal}°C ≥ ${station.t_high}°C`);
      if (station.t_low != null && latestVal <= station.t_low)
        alerts.push(`低溫警報：${latestVal}°C ≤ ${station.t_low}°C`);
    }
    return { latest_date: latestDate, latest_value: latestVal, alerts };
  }

  // ── Colormaps（GIF 匯出用）────────────────────────────────
  const CMAPS = {
    ocean: [[0, "#030085"], [.1, "#0028c8"], [.22, "#0066ff"], [.32, "#00b4e6"],
      [.42, "#00e6b4"], [.52, "#80ff80"], [.62, "#ffff00"], [.72, "#ffaa00"],
      [.82, "#ff4400"], [.92, "#cc0000"], [1, "#660000"]],
    rdbu_r: [[0, "#053061"], [.1, "#2166ac"], [.2, "#4393c3"], [.3, "#92c5de"],
      [.4, "#d1e5f0"], [.5, "#f7f7f7"], [.6, "#fddbc7"], [.7, "#f4a582"],
      [.8, "#d6604d"], [.9, "#b2182b"], [1, "#67001f"]],
    plasma: [[0, "#0d0887"], [.11, "#46039f"], [.22, "#7201a8"], [.33, "#9c179e"],
      [.44, "#bd3786"], [.56, "#d8576b"], [.67, "#ed7953"], [.78, "#fb9f3a"],
      [.89, "#fdca26"], [1, "#f0f921"]],
    viridis: [[0, "#440154"], [.11, "#482878"], [.22, "#3e4989"], [.33, "#31688e"],
      [.44, "#26828e"], [.56, "#1f9e89"], [.67, "#35b779"], [.78, "#6ece58"],
      [.89, "#b5de2b"], [1, "#fde725"]],
    dhw: [[0, "#ffffff"], [.2, "#fce94f"], [.4, "#f57900"], [.6, "#cc0000"],
      [.8, "#5c0000"], [1, "#2e0854"]],
  };
  function hex2rgb(h) {
    return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  }
  function makeCmapLUT(stops, n = 256) {
    const lut = new Uint8Array(n * 3);
    for (let k = 0; k < n; k++) {
      const t = k / (n - 1);
      let a = stops[0], b = stops[stops.length - 1];
      for (let s = 0; s < stops.length - 1; s++)
        if (t >= stops[s][0] && t <= stops[s + 1][0]) { a = stops[s]; b = stops[s + 1]; break; }
      const f = (b[0] === a[0]) ? 0 : (t - a[0]) / (b[0] - a[0]);
      const ca = hex2rgb(a[1]), cb = hex2rgb(b[1]);
      for (let c = 0; c < 3; c++) lut[k * 3 + c] = Math.round(ca[c] + (cb[c] - ca[c]) * f);
    }
    return lut;
  }

  function gifRange(stk, anomaly, baseline) {
    const kind = DATASETS[stk.dataset]?.kind || "sst";
    if (anomaly) {
      const anoms = [];
      for (let i = 0; i < stk.frames.length; i++) {
        const a = seriesAnomaly(stk, i, baseline);
        const abs = new Float32Array(a.length);
        for (let k = 0; k < a.length; k++) abs[k] = Math.abs(a[k]);
        anoms.push(abs);
      }
      const amax = Math.max(0.1, nanPercentile(anoms, 98));
      return { cmap: "rdbu_r", label: "ΔSST (°C)", vmin: -amax, vmax: amax };
    }
    if (kind === "ssh") {
      const abs = stk.frames.map(f => { const b = new Float32Array(f.length); for (let k = 0; k < f.length; k++) b[k] = Math.abs(f[k]); return b; });
      const amax = Math.max(0.1, nanPercentile(abs, 98));
      return { cmap: "rdbu_r", label: "SLA (m)", vmin: -amax, vmax: amax };
    }
    if (kind === "speed")
      return { cmap: "plasma", label: "Speed (m/s)", vmin: 0, vmax: Math.max(0.5, nanPercentile(stk.frames, 99)) };
    if (kind === "chl")
      return { cmap: "viridis", label: "Chl (mg/m³)", vmin: 0.05, vmax: Math.max(1, nanPercentile(stk.frames, 99)) };
    if (kind === "anom") {
      const abs = stk.frames.map(f => { const b = new Float32Array(f.length); for (let k = 0; k < f.length; k++) b[k] = Math.abs(f[k]); return b; });
      const amax = Math.max(0.5, nanPercentile(abs, 98));
      return { cmap: "rdbu_r", label: "SST anomaly (°C)", vmin: -amax, vmax: amax };
    }
    if (kind === "dhw")
      return { cmap: "dhw", label: "DHW (°C-weeks)", vmin: 0, vmax: Math.max(8, nanPercentile(stk.frames, 99)) };
    return { cmap: "ocean", label: "SST (°C)", vmin: nanPercentile(stk.frames, 1), vmax: nanPercentile(stk.frames, 99) };
  }

  async function exportGifBlob(stk, anomaly, baseline, fps) {
    const { GIFEncoder, quantize, applyPalette } = window.gifenc;
    const rng = gifRange(stk, anomaly, baseline);
    const lut = makeCmapLUT(CMAPS[rng.cmap]);
    const ny = stk.ny, nx = stk.nx;
    // 版面
    const plotW = 640, plotH = Math.round(plotW * ny / nx);
    const W = plotW + 90, H = plotH + 64;
    const cnv = document.createElement("canvas");
    cnv.width = W; cnv.height = H;
    const ctx = cnv.getContext("2d", { willReadFrequently: true });
    const gridCnv = document.createElement("canvas");
    gridCnv.width = nx; gridCnv.height = ny;
    const gctx = gridCnv.getContext("2d");
    const img = gctx.createImageData(nx, ny);
    const gif = GIFEncoder();

    for (let i = 0; i < stk.frames.length; i++) {
      const arr = frameArray(stk, i, anomaly, baseline);
      for (let r = 0; r < ny; r++) {
        const sr = ny - 1 - r; // origin lower
        for (let c = 0; c < nx; c++) {
          const v = arr[sr * nx + c];
          const o = (r * nx + c) * 4;
          if (!Number.isFinite(v)) { // 陸地：深灰
            img.data[o] = 26; img.data[o + 1] = 32; img.data[o + 2] = 44; img.data[o + 3] = 255;
          } else {
            let t = (v - rng.vmin) / (rng.vmax - rng.vmin);
            t = Math.max(0, Math.min(1, t));
            const k = Math.round(t * 255) * 3;
            img.data[o] = lut[k]; img.data[o + 1] = lut[k + 1]; img.data[o + 2] = lut[k + 2]; img.data[o + 3] = 255;
          }
        }
      }
      gctx.putImageData(img, 0, 0);
      // compose
      ctx.fillStyle = "#050d1a"; ctx.fillRect(0, 0, W, H);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(gridCnv, 10, 40, plotW, plotH);
      ctx.fillStyle = "#e2e8f0"; ctx.font = "bold 15px sans-serif";
      ctx.fillText(`GHRSST MUR ${anomaly ? "距平" : DATASETS[stk.dataset]?.name || "SST"}  ${stk.dates[i]}`, 12, 26);
      // colorbar
      const cbX = plotW + 28, cbY = 40, cbH = plotH;
      for (let y = 0; y < cbH; y++) {
        const k = Math.round((1 - y / (cbH - 1)) * 255) * 3;
        ctx.fillStyle = `rgb(${lut[k]},${lut[k + 1]},${lut[k + 2]})`;
        ctx.fillRect(cbX, cbY + y, 16, 1);
      }
      ctx.strokeStyle = "#14b8a6"; ctx.strokeRect(cbX - .5, cbY - .5, 17, cbH + 1);
      ctx.fillStyle = "#cbd5e1"; ctx.font = "11px sans-serif";
      ctx.fillText(rng.vmax.toFixed(1), cbX + 20, cbY + 10);
      ctx.fillText(rng.vmin.toFixed(1), cbX + 20, cbY + cbH);
      ctx.save();
      ctx.translate(cbX + 40, cbY + cbH / 2); ctx.rotate(Math.PI / 2);
      ctx.textAlign = "center"; ctx.fillText(rng.label, 0, 0);
      ctx.restore();
      ctx.fillStyle = "#475569"; ctx.font = "9px sans-serif";
      ctx.fillText("FRI MOA · NASA JPL MUR v4.1 via NOAA ERDDAP", 12, H - 8);

      const { data } = ctx.getImageData(0, 0, W, H);
      const palette = quantize(data, 256);
      const indexed = applyPalette(data, palette);
      gif.writeFrame(indexed, W, H, { palette, delay: Math.round(1000 / Math.max(1, fps)) });
      log(`  ↳ GIF frame ${i + 1}/${stk.frames.length}`);
      await sleep(0);
    }
    gif.finish();
    return new Blob([gif.bytes()], { type: "image/gif" });
  }

  // ── Overlay payloads ──────────────────────────────────────
  function chlPayload(g, maxPoints, threshold) {
    let step = 1;
    const countAt = (st) => {
      let c = 0;
      for (let i = 0; i < g.ny; i += st)
        for (let j = 0; j < g.nx; j += st) {
          const v = g.data[i * g.nx + j];
          if (Number.isFinite(v) && v >= threshold) c++;
        }
      return c;
    };
    while (countAt(step) > maxPoints && step < 20) step++;
    const lons = [], lats = [], chl = [];
    for (let i = 0; i < g.ny; i += step)
      for (let j = 0; j < g.nx; j += step) {
        const v = g.data[i * g.nx + j];
        if (Number.isFinite(v) && v >= threshold) {
          lats.push(round3(g.lat[i])); lons.push(round3(g.lon[j])); chl.push(round3(v));
        }
      }
    return {
      lons, lats, chl, step, threshold,
      min: chl.length ? round3(Math.min(...chl)) : null,
      max: chl.length ? round3(Math.max(...chl)) : null,
      count: chl.length,
    };
  }

  function currentsPayload(g, maxArrows) {
    let step = 1;
    while (Math.floor(g.ny / step) * Math.floor(g.nx / step) > maxArrows) step++;
    const lons = [], lats = [], uu = [], vv = [], ss = [], dd = [];
    let maxSpd = -Infinity;
    for (let i = 0; i < g.ny; i += step)
      for (let j = 0; j < g.nx; j += step) {
        const u = g.u[i * g.nx + j], v = g.v[i * g.nx + j];
        const spd = Math.hypot(u, v);
        if (!Number.isFinite(spd)) continue;
        lats.push(round3(g.lat[i])); lons.push(round3(g.lon[j]));
        uu.push(round3(u)); vv.push(round3(v)); ss.push(round3(spd));
        dd.push(Math.round(((Math.atan2(u, v) * 180 / Math.PI) + 360) % 360 * 10) / 10);
        if (spd > maxSpd) maxSpd = spd;
      }
    return { lons, lats, u: uu, v: vv, speed: ss, dir: dd, step,
      max_speed: Number.isFinite(maxSpd) ? round3(maxSpd) : null };
  }

  // ── Fronts GeoJSON（相鄰前緣像素連線段）────────────────────
  function frontsToGeojson(mask, field) {
    const { ny, nx, lat, lon } = field;
    const lines = [];
    for (let i = 0; i < ny; i++) {
      for (let j = 0; j < nx; j++) {
        if (!mask[i * nx + j]) continue;
        const x0 = round4(lon[j]), y0 = round4(lat[i]);
        // 只往「右、下、右下、左下」連，避免重複
        const nbs = [[0, 1], [1, 0], [1, 1], [1, -1]];
        for (const [di, dj] of nbs) {
          const qi = i + di, qj = j + dj;
          if (qi < 0 || qi >= ny || qj < 0 || qj >= nx) continue;
          if (mask[qi * nx + qj])
            lines.push([[x0, y0], [round4(lon[qj]), round4(lat[qi])]]);
        }
      }
    }
    return {
      type: "FeatureCollection",
      crs: { type: "name", properties: { name: "urn:ogc:def:crs:OGC:1.3:CRS84" } },
      features: [{
        type: "Feature",
        geometry: { type: "MultiLineString", coordinates: lines },
        properties: { n_segments: lines.length, method: "Cayula-Cornillon (browser)" },
      }],
    };
  }

  // ── CSV export ────────────────────────────────────────────
  function cropGrid(field, lat0, lat1, lon0, lon1) {
    if (lat0 > lat1) [lat0, lat1] = [lat1, lat0];
    if (lon0 > lon1) [lon0, lon1] = [lon1, lon0];
    const ii = [], jj = [];
    for (let i = 0; i < field.ny; i++) if (field.lat[i] >= lat0 && field.lat[i] <= lat1) ii.push(i);
    for (let j = 0; j < field.nx; j++) if (field.lon[j] >= lon0 && field.lon[j] <= lon1) jj.push(j);
    if (ii.length < 2 || jj.length < 2) throw new Error("裁切範圍內無資料格點");
    return { ii, jj };
  }

  function exportCsvText(field, ii, jj, varName = "sst_c", maxRows = 400000) {
    let stride = 1;
    while ((ii.length / stride) * (jj.length / stride) > maxRows) stride++;
    const parts = [`lon,lat,${varName}\n`];
    for (let a = 0; a < ii.length; a += stride) {
      const i = ii[a];
      for (let b = 0; b < jj.length; b += stride) {
        const j = jj[b];
        const v = field.data[i * field.nx + j];
        if (Number.isFinite(v))
          parts.push(`${field.lon[j].toFixed(4)},${field.lat[i].toFixed(4)},${v.toFixed(3)}\n`);
      }
    }
    return { text: parts.join(""), stride };
  }

  // ── 目前網格來源（field / series 影格）─────────────────────
  function currentGrid(source, index) {
    if (source === "series" && S.series) {
      const stk = S.series;
      const i = Math.max(0, Math.min(stk.dates.length - 1, index));
      return {
        lat: stk.lat, lon: stk.lon, data: stk.frames[i],
        ny: stk.ny, nx: stk.nx,
        label: `${stk.dataset} ${stk.dates[i]}`,
      };
    }
    if (!S.field) return null;
    return { ...S.field, label: S.field.date };
  }

  // ── 主資料載入 ─────────────────────────────────────────────
  async function loadMainField(date, progressCb) {
    const stride = strideForMaxPoints(S.maxPoints);
    const g = await fetchDay(date, stride, "mur", progressCb);
    if (!g) return null;
    const f = {
      lat: g.lat, lon: g.lon, data: g.data, ny: g.ny, nx: g.nx,
      date, filename: `MUR_ERDDAP_${date}_s${stride}.nc`, stride,
      stats: finiteStats(g.data),
    };
    S.field = f;
    S.fronts = null; S.frontsField = null;
    return f;
  }

  async function findLatestDate(maxBack = 10) {
    const today = new Date();
    for (let k = 1; k <= maxBack; k++) { // MUR 通常延遲 1-2 天
      const d = new Date(today); d.setUTCDate(d.getUTCDate() - k);
      const ds = d.toISOString().slice(0, 10);
      const g = await fetchDay(ds, strideForMaxPoints(S.maxPoints), "mur",
        (p) => { S.downloadStatus.progress = Math.round(p * 10) / 10; });
      if (g) return ds;
    }
    return null;
  }

  function recentDates(n = 15) {
    const out = [];
    const today = new Date();
    for (let k = 1; k <= n; k++) {
      const d = new Date(today); d.setUTCDate(d.getUTCDate() - k);
      out.push(d.toISOString().slice(0, 10));
    }
    return out;
  }

  // ── Response helpers ──────────────────────────────────────
  function jres(obj, status = 200, headers = {}) {
    return new Response(JSON.stringify(obj), {
      status, headers: { "Content-Type": "application/json", ...headers },
    });
  }
  function blobRes(blob, filename, mime) {
    return new Response(blob, {
      status: 200,
      headers: {
        "Content-Type": mime || "application/octet-stream",
        "Content-Disposition": `attachment; filename=${filename}`,
      },
    });
  }

  // ── Router ────────────────────────────────────────────────
  async function route(url, opts) {
    const base = (location.origin && location.origin !== "null")
      ? location.origin : "http://localhost";
    const u = new URL(url, base);
    const path = u.pathname.replace(/^.*\/api\//, "/api/");
    const q = u.searchParams;
    const method = (opts && opts.method || "GET").toUpperCase();
    const body = opts && opts.body ? JSON.parse(typeof opts.body === "string" ? opts.body : "{}") : {};

    try {
      // ── 基本狀態 ──
      if (path === "/api/logs")
        return jres({ logs: S.logs.slice(parseInt(q.get("after") || "0", 10)), total: S.logs.length });

      if (path === "/api/token_status")
        return jres({ valid: true, message: "靜態版：資料來自 NOAA ERDDAP（免 NASA 認證）" });

      if (path === "/api/status") {
        if (!S.field) return jres({ loaded: false });
        return jres({
          loaded: true, filename: S.field.filename, date: S.field.date,
          shape: [S.field.ny, S.field.nx], stats: S.field.stats,
          fronts_available: !!S.fronts,
        });
      }

      if (path === "/api/coastline") {
        if (!S.coastline) {
          try {
            const base = location.pathname.replace(/[^/]*$/, "");
            const r = await fetch(base + "data/coastline.json");
            S.coastline = (await r.json()).polygons || [];
          } catch (_) { S.coastline = []; }
        }
        return jres({ polygons: S.coastline });
      }

      if (path === "/api/datasets")
        return jres({
          datasets: Object.entries(DATASETS).map(([k, v]) =>
            ({ key: k, name: v.name, kind: v.kind, default_stride: v.default_stride })),
        });

      // ── 檔案清單（靜態版＝近 15 天 ERDDAP 日期）──
      if (path === "/api/files") {
        const stride = strideForMaxPoints(S.maxPoints);
        const mb = Math.round((NATIVE_NY / stride) * (NATIVE_NX / stride) * 8 / 1e5) / 10;
        return jres({
          files: recentDates().map(d => ({
            name: `MUR_ERDDAP_${d}_s${stride}.nc`, date: d, size_mb: mb,
            mtime: d + "T09:00:00",
          })),
        });
      }

      if (path === "/api/load" && method === "POST") {
        const m = String(body.filename || "").match(/(\d{4}-\d{2}-\d{2})/);
        if (!m) return jres({ ok: false, error: "無法從檔名解析日期" }, 400);
        log(`📂 載入（ERDDAP）：${m[1]}`);
        let f = await loadMainField(m[1]);
        if (!f) {
          // MUR 於 ERDDAP 通常延遲 1-2 天發布；若點選的是最近日期，往前回退最多 3 天
          log(`ℹ️ ${m[1]} 尚未發布，自動往前回退尋找最新可用日期…`);
          const d0 = new Date(m[1] + "T00:00:00Z");
          for (let k = 1; k <= 3 && !f; k++) {
            const d = new Date(d0); d.setUTCDate(d.getUTCDate() - k);
            f = await loadMainField(d.toISOString().slice(0, 10));
          }
          if (f) log(`ℹ️ 改以最新可用日期 ${f.date} 載入`);
        }
        if (!f) return jres({ ok: false, error: `${m[1]}（含往前 3 天）資料取得失敗（尚未發布或連線問題）` }, 502);
        log(`✅ 載入完成 — ${f.date} | shape=${f.ny}×${f.nx} | T=${f.stats.min} ~ ${f.stats.max} °C`);
        return jres({ ok: true });
      }

      if (path === "/api/upload" && method === "POST")
        return jres({ ok: false, error: "GitHub Pages 靜態版不支援 .nc 上傳（無伺服器）。請改用「下載最新」或本機檔案清單（近 15 天 ERDDAP 資料）；需要處理自有 .nc 檔請使用本機 Flask 版。" }, 501);

      // ── SST 主圖 ──
      if (path === "/api/sst") {
        const mp = parseInt(q.get("max_points") || "220000", 10);
        if (mp !== S.maxPoints) {
          S.maxPoints = mp;
          if (S.field) { // 解析度變更 → 以新 stride 重新取得
            log(`🔁 解析度變更，以 ERDDAP stride ${strideForMaxPoints(mp)} 重新取得 ${S.field.date}`);
            await loadMainField(S.field.date);
          }
        }
        if (!S.field) return jres({ loaded: false });
        return jres({ loaded: true, ...gridToPayload(S.field, mp) });
      }

      // ── NASA 下載 → ERDDAP 最新 ──
      if (path === "/api/download" && method === "POST") {
        if (S.downloadStatus.active) return jres({ ok: false, error: "下載進行中" }, 409);
        S.downloadStatus = { active: true, progress: 0, message: "啟動下載", completed: false, error: null, filename: null };
        (async () => {
          try {
            log("🔍 查詢 NOAA ERDDAP 最新 MUR 日期 …");
            const d = await findLatestDate();
            if (!d) throw new Error("近 10 天皆無資料（ERDDAP 連線問題？）");
            S.downloadStatus.filename = `MUR_ERDDAP_${d}.nc`;
            S.downloadStatus.message = `下載 ${d}`;
            const f = S.field && S.field.date === d ? S.field : await loadMainField(d,
              (p) => { S.downloadStatus.progress = Math.round(p * 10) / 10; });
            if (!f) throw new Error("下載失敗");
            Object.assign(S.downloadStatus, { active: false, completed: true, progress: 100, message: "完成" });
            log(`✅ 載入：${f.filename} | T=${f.stats.min} ~ ${f.stats.max} °C`);
          } catch (e) {
            log(`❌ 下載/載入失敗：${e.message}`);
            Object.assign(S.downloadStatus, { active: false, completed: false, error: e.message, message: "失敗" });
          }
        })();
        return jres({ ok: true });
      }
      if (path === "/api/download/status") return jres({ ...S.downloadStatus });

      // ── 前緣偵測 ──
      if (path === "/api/fronts" && method === "GET") {
        if (!S.fronts || !S.frontsField)
          return jres({ available: false, ...S.frontsStatus });
        const f = S.frontsField, mask = S.fronts;
        const pts = [];
        for (let i = 0; i < f.ny; i++)
          for (let j = 0; j < f.nx; j++)
            if (mask[i * f.nx + j]) pts.push([f.lon[j], f.lat[i]]);
        let sel = pts;
        const MAXP = 25000;
        if (pts.length > MAXP) {
          sel = [];
          for (let k = 0; k < MAXP; k++)
            sel.push(pts[Math.floor(k * (pts.length - 1) / (MAXP - 1))]);
        }
        return jres({
          available: true,
          lons: sel.map(p => round4(p[0])), lats: sel.map(p => round4(p[1])),
          count: pts.length, ...S.frontsStatus,
        });
      }
      if (path === "/api/fronts" && method === "POST") {
        if (!S.field) return jres({ ok: false, error: "尚未載入資料" }, 400);
        if (S.frontsStatus.active) return jres({ ok: false, error: "偵測進行中" }, 409);
        S.frontsStatus = { active: true, completed: false, error: null };
        const field = S.field;
        (async () => {
          try {
            log("🔍 開始 Cayula-Cornillon 偵測…");
            const mask = await detectFronts(field);
            S.fronts = mask; S.frontsField = field;
            S.frontsStatus = { active: false, completed: true, error: null };
            log("✅ 海洋前緣偵測完成");
          } catch (e) {
            log(`❌ 偵測失敗：${e.message}`);
            S.frontsStatus = { active: false, completed: false, error: e.message };
          }
        })();
        return jres({ ok: true });
      }

      if (path === "/api/fronts/geojson") {
        if (!S.fronts || !S.frontsField)
          return jres({ error: "尚未執行前緣偵測" }, 400);
        const gj = frontsToGeojson(S.fronts, S.frontsField);
        log(`🗺 前緣 GeoJSON 匯出：${gj.features[0].properties.n_segments} 條線段`);
        return blobRes(new Blob([JSON.stringify(gj)], { type: "application/geo+json" }),
          `fronts_${S.frontsField.date}.geojson`, "application/geo+json");
      }

      // ── 時間序列 ──
      if (path === "/api/series/load" && method === "POST") {
        const { start, end } = body;
        const dataset = body.dataset || "mur";
        if (!DATASETS[dataset]) return jres({ ok: false, error: `未知資料集：${dataset}` }, 400);
        const stride = parseInt(body.stride, 10) || DATASETS[dataset].default_stride;
        if (!start || !end) return jres({ ok: false, error: "缺少 start / end 日期" }, 400);
        let dates;
        try { dates = dateRange(start, end); }
        catch (e) { return jres({ ok: false, error: e.message }, 400); }
        if (S.seriesStatus.active) return jres({ ok: false, error: "序列下載進行中" }, 409);
        S.seriesStatus = { active: true, progress: 0, message: "啟動", completed: false, error: null };
        (async () => {
          try {
            log(`🎞 建立時間序列 ${start} ~ ${end}（${DATASETS[dataset].name}, stride ${stride}）…`);
            const kept = [], frames = [];
            let lat = null, lon = null;
            for (let k = 0; k < dates.length; k++) {
              S.seriesStatus.progress = Math.round(k / dates.length * 1000) / 10;
              S.seriesStatus.message = `下載 ${dates[k]}`;
              const g = await fetchDay(dates[k], stride, dataset);
              if (!g) continue;
              const arr = g.data || (g.u ? (() => { // currents → 流速
                const sp = new Float32Array(g.u.length);
                for (let x = 0; x < sp.length; x++) sp[x] = Math.hypot(g.u[x], g.v[x]);
                return sp;
              })() : null);
              if (!arr) continue;
              if (!lat) { lat = g.lat; lon = g.lon; }
              else if (arr.length !== lat.length * lon.length) { log(`  ⚠️ ${dates[k]} 網格不一致，略過`); continue; }
              frames.push(arr); kept.push(dates[k]);
            }
            if (!frames.length) throw new Error("區間內無任何可用資料");
            S.series = { dates: kept, lat, lon, ny: lat.length, nx: lon.length, frames, dataset };
            Object.assign(S.seriesStatus, { active: false, completed: true, progress: 100, message: "完成" });
            log(`✅ 時間序列就緒：${kept[0]} ~ ${kept[kept.length - 1]}（${kept.length} 天，網格 ${lat.length}×${lon.length}）`);
          } catch (e) {
            log(`❌ 時間序列失敗：${e.message}`);
            Object.assign(S.seriesStatus, { active: false, completed: false, error: e.message });
          }
        })();
        return jres({ ok: true });
      }

      if (path === "/api/series/status")
        return jres({ ...S.seriesStatus, nframes: S.series ? S.series.dates.length : 0 });

      if (path === "/api/series/meta") {
        if (!S.series) return jres({ available: false });
        const stk = S.series;
        return jres({
          available: true, dataset: stk.dataset,
          kind: DATASETS[stk.dataset]?.kind || "sst",
          dates: stk.dates, shape: [stk.ny, stk.nx],
          stats: stk.dates.map((_, i) => finiteStats(stk.frames[i])),
        });
      }

      if (path === "/api/series/frame") {
        const i = parseInt(q.get("index") || "0", 10);
        const anomaly = q.get("anomaly") === "1";
        const baseline = parseInt(q.get("baseline") || "30", 10);
        if (!S.series) return jres({ error: "尚未載入時間序列" }, 400);
        if (i < 0 || i >= S.series.dates.length) return jres({ error: "index 超出範圍" }, 400);
        try { return jres(framePayload(S.series, i, anomaly, baseline)); }
        catch (e) { return jres({ error: e.message }, 400); }
      }

      if (path === "/api/series/export.gif") {
        if (!S.series) return jres({ error: "尚未載入時間序列" }, 400);
        const anomaly = q.get("anomaly") === "1";
        const baseline = parseInt(q.get("baseline") || "30", 10);
        const fps = Math.max(1, Math.min(12, parseInt(q.get("fps") || "4", 10)));
        const blob = await exportGifBlob(S.series, anomaly, baseline, fps);
        log(`💾 GIF 匯出完成（${S.series.dates.length} 影格）`);
        return blobRes(blob, `MUR_${anomaly ? "anomaly" : "sst"}_${S.series.dates[0]}_${S.series.dates[S.series.dates.length - 1]}.gif`, "image/gif");
      }

      // ── 測站 ──
      if (path === "/api/stations" && method === "GET")
        return jres({ stations: loadStations() });

      if (path === "/api/stations" && method === "POST") {
        const lat = parseFloat(body.lat), lon = parseFloat(body.lon);
        if (isNaN(lat) || isNaN(lon)) return jres({ ok: false, error: "缺少 lat / lon" }, 400);
        if (!(lat >= LAT_MIN && lat <= LAT_MAX && lon >= LON_MIN && lon <= LON_MAX))
          return jres({ ok: false, error: "點位超出系統範圍（114–162°E, 17–56°N）" }, 400);
        const st = {
          id: Math.random().toString(16).slice(2, 10),
          name: String(body.name || "").trim().slice(0, 40) || `站點 ${lat.toFixed(2)}N ${lon.toFixed(2)}E`,
          lat: round4(lat), lon: round4(lon),
          t_high: body.t_high == null ? null : parseFloat(body.t_high),
          t_low: body.t_low == null ? null : parseFloat(body.t_low),
          created: new Date().toISOString().slice(0, 10),
        };
        const sts = loadStations(); sts.push(st); saveStations(sts);
        log(`📍 新增測站：${st.name}（${st.lat}N, ${st.lon}E）`);
        return jres({ ok: true, station: st });
      }

      let m = path.match(/^\/api\/stations\/([^/]+)\/series$/);
      if (m) {
        const days = Math.max(7, Math.min(366, parseInt(q.get("days") || "60", 10)));
        const station = loadStations().find(s => s.id === m[1]);
        if (!station) return jres({ error: "測站不存在" }, 404);
        try {
          const series = await fetchPointSeries(station.lat, station.lon, days);
          return jres({ station, ...series, ...evaluateAlerts(station, series) });
        } catch (e) { return jres({ error: e.message }, 502); }
      }

      m = path.match(/^\/api\/stations\/([^/]+)$/);
      if (m && method === "DELETE") {
        const sts = loadStations();
        const kept = sts.filter(s => s.id !== m[1]);
        if (kept.length === sts.length) return jres({ ok: false, error: "測站不存在" }, 404);
        saveStations(kept);
        log(`🗑 刪除測站 ${m[1]}`);
        return jres({ ok: true });
      }

      // ── 剖面 ──
      if (path === "/api/transect" && method === "POST") {
        const { lat1, lon1, lat2, lon2 } = body;
        if ([lat1, lon1, lat2, lon2].some(v => typeof v !== "number"))
          return jres({ error: "缺少端點座標" }, 400);
        const g = currentGrid(body.source || "field", parseInt(body.index || 0, 10));
        if (!g) return jres({ error: "尚未載入資料" }, 400);
        const res = transect(g.lat, g.lon, g.data, g.ny, g.nx, lat1, lon1, lat2, lon2,
          parseInt(body.n || 300, 10));
        res.label = g.label;
        log(`📏 剖面：(${lat1.toFixed(2)}N,${lon1.toFixed(2)}E)→(${lat2.toFixed(2)}N,${lon2.toFixed(2)}E) ${res.total_km} km，最大梯度 ${res.max_grad} °C/km`);
        return jres(res);
      }

      // ── 區域匯出 ──
      if (path === "/api/export") {
        const fmt = q.get("fmt") || "csv";
        const g = currentGrid(q.get("source") || "field", parseInt(q.get("index") || "0", 10));
        if (!g) return jres({ error: "尚未載入資料" }, 400);
        if (fmt !== "csv")
          return jres({ error: `靜態版僅支援 CSV 匯出（${fmt.toUpperCase()} 需伺服器端函式庫）。CSV 可直接匯入 QGIS / ArcGIS / Excel。` }, 501);
        let ii, jj;
        try {
          ({ ii, jj } = cropGrid(g,
            parseFloat(q.get("lat0") ?? g.lat[0]), parseFloat(q.get("lat1") ?? g.lat[g.ny - 1]),
            parseFloat(q.get("lon0") ?? g.lon[0]), parseFloat(q.get("lon1") ?? g.lon[g.nx - 1])));
        } catch (e) { return jres({ error: e.message }, 400); }
        const { text, stride } = exportCsvText(g, ii, jj);
        if (stride > 1) log(`ℹ️ CSV 過大，已降採樣 1/${stride}`);
        const safe = String(g.label).replace(/[^\w.-]+/g, "_");
        const fname = `SST_${safe}_${q.get("lat0")}N-${q.get("lat1")}N_${q.get("lon0")}E-${q.get("lon1")}E.csv`;
        log(`💾 匯出 CSV：${fname}`);
        return blobRes(new Blob([text], { type: "text/csv" }), fname, "text/csv");
      }

      // ── 疊圖 ──
      if (path === "/api/overlay/chl") {
        const date = q.get("date");
        if (!date) return jres({ error: "缺少 date" }, 400);
        const stride = parseInt(q.get("stride") || DATASETS.chl.default_stride, 10);
        const maxPoints = Math.max(200, Math.min(12000, parseInt(q.get("max_points") || "4000", 10)));
        const threshold = parseFloat(q.get("threshold") || CHL_MIN);
        const g = await fetchDayFallback(date, stride, "chl");
        if (!g) return jres({ error: `${date} 起往前 ${DATASETS.chl.fallback_days} 天皆無水色資料` }, 502);
        const payload = chlPayload(g, maxPoints, threshold);
        log(`🟢 水色點：${g.date}，${payload.count} 點 ≥${threshold} mg/m³（${payload.min}–${payload.max}）`);
        return jres({ date: g.date, requested: date, ...payload });
      }

      if (path === "/api/overlay/currents") {
        const date = q.get("date");
        if (!date) return jres({ error: "缺少 date" }, 400);
        const maxArrows = Math.max(100, Math.min(10000, parseInt(q.get("max_arrows") || "3600", 10)));
        const g = await fetchDayFallback(date, parseInt(q.get("stride") || "1", 10), "currents");
        if (!g) return jres({ error: `${date} 起往前 7 天皆無海流資料` }, 502);
        const payload = currentsPayload(g, maxArrows);
        log(`🌀 海流向量：${g.date}，${payload.lons.length} 支箭頭（最大流速 ${payload.max_speed} m/s）`);
        return jres({ date: g.date, requested: date, ...payload });
      }

      return jres({ error: `未知 API：${path}` }, 404);
    } catch (e) {
      console.error("backend error", path, e);
      return jres({ error: e.message || String(e) }, 500);
    }
  }

  // ── fetch 攔截 ────────────────────────────────────────────
  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, opts) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (url.startsWith("/api/") || url.includes("/api/") && url.startsWith(location.origin))
      return route(url, opts);
    return origFetch(input, opts);
  };

  // 啟動訊息
  log("🌐 GitHub Pages 靜態版啟動 v1.1 — 資料來源 NOAA CoastWatch ERDDAP（免認證）");
  log("ℹ️ 功能差異：NASA 1km 全解析下載與 .nc 上傳改由 ERDDAP 子集取代；匯出支援 CSV / GeoJSON / GIF / PNG");

  // 對外（除錯/測試用）
  window.__SST_BACKEND__ = {
    S, DATASETS, route, transect, cayulaCornillon, removeSmallFronts, tableToGrid,
    seriesAnomaly, framePayload, chlPayload, currentsPayload, dateRange,
    finiteStats, gridToPayload, makeCmapLUT, frontsToGeojson, exportCsvText,
    cropGrid, parseGridNc, strideForMaxPoints, bilinear, haversine,
  };
})();
// build: v1.1 jsonp-fallback

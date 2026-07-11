# GHRSST MUR SST 海面水溫展示系統 — GitHub Pages 靜態版

> 農業部水產試驗所 漁海況研究小組
> Marine Environmental Research, Fisheries Research Institute, MOA

原 Flask 版（`webapp/`）之純靜態移植：**無需伺服器**，所有後端邏輯（ERDDAP 資料擷取、
NetCDF 解析、Cayula-Cornillon 前緣偵測、距平、剖面、GIF 匯出）皆在瀏覽器內執行，
資料直連 NOAA CoastWatch ERDDAP（免認證、支援 CORS）。推送到 GitHub 即自動部署。

## 部署步驟（一次設定）

先在 GitHub 網站建立空 repo（不要勾選 Add README），然後在 PowerShell **逐行**執行
（Windows PowerShell 5.1 不支援 `&&`）：

```powershell
cd D:\Ghrsst0707_web\github-pages
git init
git add .
git commit -m "GHRSST MUR SST 靜態版"
git branch -M main
git remote add origin https://github.com/<你的帳號>/ghrsst-sst-viewer.git
git push -u origin main
```

然後到 GitHub repo → **Settings → Pages** → Source 選 **Deploy from a branch**，
Branch 選 **main / (root)** → Save。約 1 分鐘後網址生效：
`https://<你的帳號>.github.io/ghrsst-sst-viewer/`

之後任何修改只需 `git add -A && git commit -m "..." && git push` 即自動更新。

## 架構

```
github-pages/
├── index.html                    單頁應用
├── data/coastline.json           海岸線（預先產生，1,019 條線段）
└── static/
    ├── css/style.css             深海主題（與 Flask 版共用）
    ├── img/fri_logo.jpg
    └── js/
        ├── app.js                前端邏輯（與 Flask 版完全相同，零修改）
        ├── backend.js            ★ 瀏覽器端後端：攔截所有 /api/* fetch，
        │                           移植 app.py + sst_processor.py + timeseries.py
        └── vendor/
            ├── netcdfjs.min.js   NetCDF-3 解析（ERDDAP .nc 回應）
            └── gifenc.min.js     GIF 編碼（動畫匯出）
```

`backend.js` 覆寫 `window.fetch`：`/api/*` 請求改由瀏覽器內實作處理，
其餘照常放行。因此前端 `app.js` 與 Flask 版共用同一份程式碼。

## 功能對照

| 功能 | Flask 版 | 靜態版 |
|---|---|---|
| 互動 SST 地圖（等溫線/海岸線/懸停） | ✅ | ✅ |
| 下載最新 MUR SST | NASA PODAAC 1km 全解析 | ERDDAP 子集（同 MUR v4.1，依顯示解析度 0.06–0.18°） |
| 本機檔案清單 | mur_data/*.nc | 近 15 天 ERDDAP 日期 |
| .nc 檔上傳 | ✅ | ❌（無伺服器；請用本機版） |
| Cayula-Cornillon 前緣偵測 v2 | ✅ | ✅（JS 移植，含 cohesion、Sobel、小物件過濾） |
| 時間序列動畫（8 資料集） | ✅ | ✅ |
| 距平模式 / 官方距平 / DHW | ✅ | ✅ |
| 定點監測站＋警報 | stations.json（共用） | localStorage（各瀏覽器獨立） |
| 剖面工具 | ✅ | ✅ |
| 葉綠素 / 海流疊圖 | ✅ | ✅ |
| GIF 匯出 | matplotlib | Canvas + gifenc |
| 區域匯出 | CSV / NetCDF / GeoTIFF | CSV（NetCDF/GeoTIFF 需伺服器） |
| 前緣 GeoJSON 匯出 | contour LineString | 相鄰像素 MultiLineString |
| PNG 匯出 | ✅ | ✅ |
| 每日通報 check_stations.py | ✅（排程） | ❌（可留在本機排程執行） |

## 資料來源（皆免認證）

NOAA CoastWatch ERDDAP：`coastwatch.pfeg.noaa.gov`、`upwell.pfeg.noaa.gov`、
`coastwatch.noaa.gov`（自動容錯切換）。資料集：MUR SST v4.1（1km）、
NOAA OISST v2.1、Geo-Polar Blended、MODIS 葉綠素-a、SSH SLA、地轉流、
MUR 官方距平、NOAA DHW。

## 本機預覽

```bash
cd github-pages
python -m http.server 8080
# 瀏覽 http://localhost:8080
```

（直接雙擊 index.html 亦可運作，但建議以 http 伺服器測試。）

## 注意事項

- **機關網路**：若有 SSL 攔截/白名單防火牆，需允許上述 NOAA 網域與
  `cdn.plot.ly`、`fonts.googleapis.com`。
- **不含任何憑證**：本靜態版完全不使用 NASA Earthdata token，
  `earthdata_token.txt` 等檔案切勿放入此 repo。
- 測站設定存於瀏覽器 localStorage，清除瀏覽資料會遺失；可用
  「前緣 GeoJSON / CSV 匯出」保存分析結果。

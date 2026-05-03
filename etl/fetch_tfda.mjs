#!/usr/bin/env node
// fetch_tfda.mjs
// 下載 TFDA 西藥許可證開放資料 (InfoId=36)、過濾在效藥證、抽出主成分 token、
// 輸出 data/tfda.json (normalized) 與 data/ingredients.json (去重成分清單)。
//
// Usage:  node etl/fetch_tfda.mjs [--source=cache|api] [--out=data]
//
// Node >= 18 (built-in fetch).

import { writeFile, mkdir } from "node:fs/promises";
import { argv } from "node:process";
import path from "node:path";

const args = Object.fromEntries(
  argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const SOURCE = args.source ?? "cache";
const OUT_DIR = args.out ?? "data";

// TFDA 開放資料端點:
//   cache: 直接下載已快取的整包 JSON (~50MB),  快但可能落後 1-2 天
//   api:   走 exportDataList.do, 較慢但永遠最新
const ENDPOINTS = {
  cache: "https://data.fda.gov.tw/cacheData/36_5.json",
  api: "https://data.fda.gov.tw/opendata/exportDataList.do?method=openData&InfoId=36",
};

const url = ENDPOINTS[SOURCE];
if (!url) {
  console.error(`unknown --source=${SOURCE}, expected 'cache' or 'api'`);
  process.exit(1);
}

console.error(`[tfda] fetching ${url}`);
const t0 = Date.now();
const res = await fetch(url, { headers: { "User-Agent": "tw-drug-ref/0.1" } });
if (!res.ok) {
  console.error(`[tfda] HTTP ${res.status}`);
  process.exit(1);
}
const raw = await res.json();
console.error(`[tfda] downloaded ${raw.length} rows in ${Date.now() - t0}ms`);

// 欄位 (TFDA 標準):
//   許可證字號, 中文品名, 英文品名, 適應症, 劑型, 包裝, 藥品類別,
//   主成分略述, 申請商名稱, 製造廠名稱, 發證日期, 有效日期,
//   註銷狀態, 註銷理由, 註銷日期, ATC_Code (新版有, 舊版無)
const isActive = (r) =>
  !r["註銷狀態"] || r["註銷狀態"].trim() === "" || r["註銷狀態"] === "未註銷";

const normalized = raw.filter(isActive).map((r) => ({
  permit_no: (r["許可證字號"] ?? "").trim(),
  name_zh: (r["中文品名"] ?? "").trim(),
  name_en: (r["英文品名"] ?? "").trim(),
  indications: (r["適應症"] ?? "").trim(),
  dosage_form: (r["劑型"] ?? "").trim(),
  package: (r["包裝"] ?? "").trim(),
  drug_class: (r["藥品類別"] ?? "").trim(), // 處方/指示/成藥
  ingredients_raw: (r["主成分略述"] ?? "").trim(),
  ingredients: tokenizeIngredients(r["主成分略述"] ?? ""),
  applicant: (r["申請商名稱"] ?? "").trim(),
  manufacturer: (r["製造廠名稱"] ?? "").trim(),
  issued_at: (r["發證日期"] ?? "").trim(),
  expires_at: (r["有效日期"] ?? "").trim(),
  atc: (r["ATC_Code"] ?? "").trim() || null, // 不一定存在
}));

console.error(`[tfda] active permits: ${normalized.length}`);

// 抽出去重成分清單, 之後給 RxNav 對照用
const ingSet = new Set();
for (const row of normalized) {
  for (const ing of row.ingredients) ingSet.add(ing);
}
const ingredients = [...ingSet].sort();
console.error(`[tfda] unique ingredient tokens: ${ingredients.length}`);

await mkdir(OUT_DIR, { recursive: true });
await writeFile(
  path.join(OUT_DIR, "tfda.json"),
  JSON.stringify(normalized, null, 0),
);
await writeFile(
  path.join(OUT_DIR, "ingredients.json"),
  JSON.stringify(ingredients, null, 2),
);

console.error(`[tfda] wrote ${OUT_DIR}/tfda.json and ${OUT_DIR}/ingredients.json`);

// ---

function tokenizeIngredients(s) {
  // 主成分略述 範例:
  //   "ACETAMINOPHEN.....500MG;CAFFEINE.....65MG"
  //   "Amoxicillin Trihydrate eq. to Amoxicillin 250mg"
  //   "每ML含;DEXTROMETHORPHAN HBR;1.5MG"
  // 策略: 切分 ; / + / 換行, 去掉劑量數字與單位, 保留純英文成分名
  if (!s) return [];
  return [
    ...new Set(
      s
        .split(/[;+\n,、]/)
        .map((t) =>
          t
            .replace(/eq\.?\s*to\s+/gi, " ")
            .replace(/[\d.]+\s*(mg|g|mcg|µg|ug|iu|u|ml|l|%)\b/gi, " ")
            .replace(/[（(].*?[)）]/g, " ")
            .replace(/[^A-Za-z\- ]+/g, " ")
            .replace(/\b(per|each|ml|tab|cap|inj|含|每)\b/gi, " ")
            .trim()
            .toLowerCase(),
        )
        .filter((t) => t.length >= 3 && /[a-z]/.test(t)),
    ),
  ];
}

#!/usr/bin/env node
// map_to_rxnorm.mjs
// 對 data/ingredients.json 裡每個成分 token 打 RxNav 取得 RxCUI + ATC,
// 結果寫到 data/rxnorm_cache.json (可斷點續跑) 與 data/mapping.json
// (TFDA 許可證字號 -> {rxcuis, ingredients_resolved, atc_codes}).
//
// Usage:  node etl/map_to_rxnorm.mjs [--rate=10] [--out=data]
//
// RxNav docs: https://lhncbc.nlm.nih.gov/RxNav/APIs/RxNormAPIs.html
// Endpoints used:
//   GET /REST/rxcui.json?name={ing}&search=2     (exact, then normalized)
//   GET /REST/approximateTerm.json?term={ing}&maxEntries=1
//   GET /REST/rxcui/{rxcui}/property.json?propName=ATC

import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { argv } from "node:process";
import path from "node:path";

const args = Object.fromEntries(
  argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const RATE = Number(args.rate ?? 10); // requests / sec, RxNav 沒硬限速但建議 <=20
const OUT_DIR = args.out ?? "data";
const CACHE_PATH = path.join(OUT_DIR, "rxnorm_cache.json");
const MAPPING_PATH = path.join(OUT_DIR, "mapping.json");
const TFDA_PATH = path.join(OUT_DIR, "tfda.json");
const ING_PATH = path.join(OUT_DIR, "ingredients.json");

await mkdir(OUT_DIR, { recursive: true });

const ingredients = JSON.parse(await readFile(ING_PATH, "utf8"));
const tfda = JSON.parse(await readFile(TFDA_PATH, "utf8"));
const cache = await loadCache();

console.error(
  `[rxnorm] ${ingredients.length} ingredients, ${Object.keys(cache).length} cached`,
);

// ---- 1. 解析所有未快取的成分 ----
const interval = 1000 / RATE;
let done = 0;
const t0 = Date.now();

for (const ing of ingredients) {
  if (cache[ing]) continue;
  cache[ing] = await resolveIngredient(ing);
  done++;
  if (done % 50 === 0) {
    await persistCache();
    const elapsed = (Date.now() - t0) / 1000;
    const rate = done / elapsed;
    const remaining = ingredients.length - Object.keys(cache).length;
    const etaSec = remaining / rate;
    console.error(
      `[rxnorm] resolved ${done} new (${rate.toFixed(1)}/s), ${remaining} left, ETA ${(etaSec / 60).toFixed(1)}min`,
    );
  }
  await sleep(interval);
}
await persistCache();
console.error(`[rxnorm] resolution done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// ---- 2. 由成分對照組出每張 TFDA 許可證的 RxCUI / ATC ----
const mapping = tfda.map((row) => {
  const ings = row.ingredients
    .map((ing) => ({ ing, ...(cache[ing] ?? { rxcui: null, atc: [] }) }))
    .filter((r) => r.rxcui);
  return {
    permit_no: row.permit_no,
    name_zh: row.name_zh,
    name_en: row.name_en,
    rxcuis: [...new Set(ings.map((r) => r.rxcui))],
    atc_codes: [...new Set(ings.flatMap((r) => r.atc))],
    ingredients_resolved: ings.map((r) => ({
      token: r.ing,
      rxcui: r.rxcui,
      rxnorm_name: r.name ?? null,
      match: r.match,
    })),
    coverage:
      row.ingredients.length === 0
        ? "no-ingredient"
        : ings.length === row.ingredients.length
        ? "full"
        : ings.length > 0
        ? "partial"
        : "none",
  };
});

await writeFile(MAPPING_PATH, JSON.stringify(mapping, null, 0));

const stats = mapping.reduce(
  (s, m) => ((s[m.coverage] = (s[m.coverage] ?? 0) + 1), s),
  {},
);
console.error(`[rxnorm] coverage:`, stats);
console.error(`[rxnorm] wrote ${MAPPING_PATH}`);

// ---

async function resolveIngredient(ing) {
  // 1. exact + normalized search
  try {
    const r = await rxFetch(
      `https://rxnav.nlm.nih.gov/REST/rxcui.json?name=${encodeURIComponent(ing)}&search=2`,
    );
    const id = r?.idGroup?.rxnormId?.[0];
    if (id) return { rxcui: id, name: r.idGroup.name, match: "exact", atc: await fetchAtc(id) };
  } catch (e) {
    /* fall through */
  }
  // 2. approximate match (糾錯 / 部分匹配)
  try {
    const r = await rxFetch(
      `https://rxnav.nlm.nih.gov/REST/approximateTerm.json?term=${encodeURIComponent(ing)}&maxEntries=1&option=1`,
    );
    const cand = r?.approximateGroup?.candidate?.[0];
    if (cand?.rxcui) {
      return {
        rxcui: cand.rxcui,
        name: cand.name ?? null,
        match: `approx(score=${cand.score})`,
        atc: await fetchAtc(cand.rxcui),
      };
    }
  } catch (e) {
    /* fall through */
  }
  return { rxcui: null, name: null, match: "none", atc: [] };
}

async function fetchAtc(rxcui) {
  // RxClass: ATC4 分類 (5 碼會落到 substance level)
  try {
    const r = await rxFetch(
      `https://rxnav.nlm.nih.gov/REST/rxclass/class/byRxcui.json?rxcui=${rxcui}&relaSource=ATC`,
    );
    const items = r?.rxclassDrugInfoList?.rxclassDrugInfo ?? [];
    return [
      ...new Set(items.map((i) => i?.rxclassMinConceptItem?.classId).filter(Boolean)),
    ];
  } catch {
    return [];
  }
}

async function rxFetch(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "tw-drug-ref/0.1" },
      });
      if (res.status === 429) {
        await sleep(2000 * (i + 1));
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === retries - 1) throw e;
      await sleep(500 * (i + 1));
    }
  }
}

async function loadCache() {
  try {
    await access(CACHE_PATH);
    return JSON.parse(await readFile(CACHE_PATH, "utf8"));
  } catch {
    return {};
  }
}

async function persistCache() {
  await writeFile(CACHE_PATH, JSON.stringify(cache, null, 0));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

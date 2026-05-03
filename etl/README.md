# TFDA ↔ RxNorm 對照 ETL

把台灣 TFDA 西藥許可證資料集 (InfoId=36, ~2 萬筆) 跟美國 NLM RxNorm
標準術語對起來，產出三層 ID 對照表 (TFDA 許可證字號 → RxCUI → ATC)，給將來
要接 FHIR / 醫療 AI / EHR 的 app 當資料骨幹。

## 為什麼要做這個

- TFDA 開放資料是台灣藥證的法定主鍵，但只有中英品名、適應症、劑型，**沒有
  RxCUI / ATC / 交互作用**。
- RxNorm 是 HL7 FHIR `Medication` resource 的預設標準，幾乎所有醫療 AI
  (Epic、Cerner、SMART on FHIR app、CDS Hooks、開源 LLM agent) 查藥都吃 RxCUI。
- 沒有對照表，等於每筆台灣藥都得在執行期動態查 RxNav，慢又脆弱。離線預先 build
  一次比較合理。

## 需求

- Node.js >= 18 (內建 `fetch`)
- 對外網路: `data.fda.gov.tw`、`rxnav.nlm.nih.gov`
- 大約 200MB 磁碟、執行 30-60 分鐘 (取決於成分數與網速)

## 步驟

```bash
# 1. 下載並正規化 TFDA 許可證
node etl/fetch_tfda.mjs --source=cache
#  → data/tfda.json          (~50MB, 全部在效藥證)
#  → data/ingredients.json   (去重成分 token, 約 3-5k 個)

# 2. 對 RxNav 查 RxCUI + ATC (可斷點續跑, 中途 Ctrl-C 沒關係)
node etl/map_to_rxnorm.mjs --rate=10
#  → data/rxnorm_cache.json  (成分 token → {rxcui, name, atc[]})
#  → data/mapping.json       (許可證字號 → {rxcuis, atc_codes, coverage})
```

## 輸出 schema

`data/mapping.json` (array):

```jsonc
{
  "permit_no": "衛部藥輸字第025001號",
  "name_zh": "普拿疼錠",
  "name_en": "PANADOL TABLETS",
  "rxcuis": ["161"],                    // RxNorm RxCUI
  "atc_codes": ["N02BE01"],             // WHO ATC code
  "ingredients_resolved": [
    { "token": "acetaminophen", "rxcui": "161", "rxnorm_name": "acetaminophen", "match": "exact" }
  ],
  "coverage": "full"                    // full | partial | none | no-ingredient
}
```

## 注意事項

- **RxNav 沒硬限速但建議 ≤20 req/s**，預設 `--rate=10` 是保守值。
- **首次跑用 cache source**，之後增量更新可改 `--source=api` 抓最新。
- **TFDA 主成分略述欄位非常髒**，`fetch_tfda.mjs` 的 `tokenizeIngredients`
  做了基本清洗 (拿掉劑量單位、複方分隔、中文標註)，但複雜複方 (中藥複方、
  維生素群、注射用混合液) 還是會落到 `partial` 或 `none`。要做到 95%+ 覆蓋率
  得針對特定 pattern 加白名單。
- **RxCUI 不等於 RxNorm SCD**：這裡拿到的是 ingredient-level RxCUI；如果要做
  到「劑型+強度」精確對照 (SCD/SBD)，得再串 `getRxConceptProperties` +
  `getAllRelatedInfo` 升級成 product-level 對照。第一版用 ingredient-level
  夠用。
- **ATC 來自 RxClass `relaSource=ATC`**，可能一個 RxCUI 對到多個 ATC4 code
  (合理，因為同成分可能跨多個治療類別)。
- **TFDA 月更**，建議每月跑一次 `fetch_tfda.mjs`，舊的 `rxnorm_cache.json`
  會被 `map_to_rxnorm.mjs` 沿用，只查新增 token。

## 不在這個 ETL 範圍

- 劑量建議、肝腎調整、交互作用、孕婦分級 — RxNorm 不提供，要從別的來源
  (DailyMed SPL、Lexicomp、UpToDate) 補。
- 中文化適應症的結構化 — TFDA 適應症欄是自由文本，要 NLP / LLM 切才能變
  ICD-10 / SNOMED CT 結構碼。

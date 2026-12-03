<!-- SPDX-License-Identifier: Apache-2.0 -->
<script lang="ts">
  import {
    calculateConversionImpact,
    formatImpactRange,
    scenarioAssumptions,
    type ByteReductionMeasurement,
    type ReplacementStatus,
  } from "@imgconvert/environmental-impact";
  import { localizedContentPage } from "./site-links";
  let {
    measurement,
    numberLocale,
    excludedCount = 0,
    batch = false,
  }: {
    measurement: ByteReductionMeasurement | undefined;
    numberLocale: string;
    excludedCount?: number;
    batch?: boolean;
  } = $props();
  const zh = $derived(numberLocale.startsWith("zh"));
  let open = $state(false);
  let cloud = $state(false);
  let days = $state<number | undefined>(365);
  let copies = $state(0);
  let replacement = $state<ReplacementStatus>("hypothetical");
  function reset() {
    cloud = false;
    days = 365;
    copies = 0;
    replacement = "hypothetical";
  }
  const result = $derived.by(() => {
    if (!open || !cloud || !measurement) return undefined;
    try {
      return calculateConversionImpact(
        {
          comparable: true,
          inputBytes: measurement.inputBytes,
          outputBytes: measurement.outputBytes,
          replacement,
        },
        scenarioAssumptions(days ?? NaN, copies),
      );
    } catch {
      return "invalid" as const;
    }
  });
</script>

<details
  class="impact-details"
  {open}
  ontoggle={(event) => {
    open = event.currentTarget.open;
    if (!open) reset();
  }}
>
  <summary>{zh ? "了解存储与环境影响" : "Explore storage and environmental impact"}</summary>
  <p>
    {zh
      ? "输出变小不代表磁盘空间已释放，也不代表已节电或减碳。"
      : "A smaller output does not establish freed disk space, electricity savings or avoided emissions."}
  </p>
  {#if batch}
    <p>
      {zh
        ? "此批量面板对上方合资格结果使用统一假设；不会合并单文件面板的替换状态或环境估算。"
        : "This batch panel applies one shared scenario to the eligible results above. It does not combine replacement states or estimates from individual panels."}
    </p>
  {/if}
  {#if excludedCount > 0}
    <p>
      {zh
        ? `另有 ${excludedCount} 个已完成结果不适合比较，未计入。`
        : `${excludedCount} other completed results are not comparable and are excluded.`}
    </p>
  {/if}
  {#if !measurement}
    <p>
      {zh
        ? "仅对单个静态栅格图片输出估算；文档、矢量图、动图及多输出结果不参与。"
        : "Estimates cover single static raster outputs only; documents, vectors, animations and multiple outputs are excluded."}
    </p>
  {:else}
    <label
      >{zh ? "存储情景" : "Storage scenario"}
      <select aria-label={zh ? "存储情景" : "Storage scenario"} bind:value={cloud}>
        <option value={false}
          >{zh ? "本地或未知：仅展示字节变化" : "Local or unknown: byte measurements only"}</option
        >
        <option value={true}
          >{zh ? "探索云存储假设" : "Explore a cloud storage hypothetical"}</option
        >
      </select>
    </label>
    {#if cloud}
      <label
        >{zh ? "原文件" : "Original files"}
        <select aria-label={zh ? "原文件" : "Original files"} bind:value={replacement}>
          <option value="hypothetical"
            >{zh ? "假设用输出替换原图" : "Assume outputs replace originals"}</option
          >
          <option value="confirmed"
            >{zh ? "我已替换原图（自行确认）" : "I replaced the originals (self-reported)"}</option
          >
          <option value="retained">{zh ? "仍保留原图" : "Originals are retained"}</option>
        </select>
      </label>
      <label
        >{zh ? "保留天数（0–3650）" : "Retention days (0–3650)"}<input
          type="number"
          min="0"
          max="3650"
          step="1"
          bind:value={days}
        /></label
      >
      <label
        >{zh ? "副本数" : "Copies"}<select bind:value={copies}
          ><option value={0}>1–3</option>{#each [1, 2, 3] as n (n)}<option value={n}>{n}</option
            >{/each}</select
        ></label
      >
      <div aria-live="polite">
        {#if result === "invalid"}
          <p role="alert">
            {zh ? "请输入 0 至 3650 的整数天数。" : "Enter a whole number of days from 0 to 3650."}
          </p>
        {:else if result?.kind === "estimate"}
          <p>
            <strong>{zh ? "云存储情景估算" : "Cloud storage scenario estimate"}</strong><br
            />{formatImpactRange(result.estimate.energyWattHours, "energy", numberLocale)} · {formatImpactRange(
              result.estimate.carbonGramsCo2,
              "carbon",
              numberLocale,
            )}
          </p>
          <p>
            {zh
              ? "采用平均容量分摊模型；这是假设范围，不是已实现或净减排，也不是置信区间。即使自行确认替换，仍只是估算。"
              : "Average capacity allocation; this is an assumption range, not achieved or net reductions or a confidence interval. Self-reported replacement remains an estimate."}
          </p>
        {:else if result?.kind === "unavailable"}
          <p>
            {result.reason === "original-retained"
              ? zh
                ? "原图仍保留，不能据此计算正向存储减排。"
                : "Retaining originals does not support a positive storage reduction estimate."
              : zh
                ? "输出没有净减少，不计算正向环境效益。"
                : "There is no net output reduction to estimate a positive benefit from."}
          </p>
        {/if}
      </div>
      <p>
        {zh
          ? "模型 v1.0.0 · 不含转换耗电、网络传输、硬件制造与处置；参数仅在当前面板内使用。"
          : "Model v1.0.0 · Excludes conversion energy, networks, hardware manufacture and disposal. Settings stay in this panel."}
      </p>
    {/if}
  {/if}
  <a href={localizedContentPage(zh ? "zh" : "en", "environment")} target="_blank" rel="noreferrer"
    >{zh ? "方法、系数与来源 ↗" : "Method, factors and sources ↗"}</a
  >
</details>

<style>
  .impact-details {
    color: var(--ink);
    background: var(--paper);
    padding: 0.65rem;
    border-radius: 0.3rem;
    margin-block: 0.65rem;
    font-size: 0.8rem;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }
  summary {
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 0.2em;
  }
  p {
    color: inherit;
    margin-block: 0.6rem;
  }
  label {
    display: grid;
    gap: 0.25rem;
    margin-block: 0.65rem;
  }
  input,
  select {
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    font: inherit;
    color: inherit;
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 0.3rem;
    padding: 0.4rem;
  }
  option {
    color: var(--ink);
    background: var(--paper-raised);
  }
  a {
    color: inherit;
  }
  :focus-visible {
    outline: 2px solid currentColor;
    outline-offset: 3px;
  }
</style>

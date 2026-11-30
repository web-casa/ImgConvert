<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (C) 2026 ImgConvert contributors -->
<script lang="ts">
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import { onMount } from "svelte";
  import { links, type Locale } from "./lib/content";
  import { homeContent } from "./lib/home";

  // A working encoder, not a mock-up: the sample is re-encoded by the browser on every change, so
  // the byte counts below are measured. Nothing leaves the page, which is the product's whole point.
  const SAMPLE = "/images/generated/hero-pixel-forge.webp";
  const SIZE = 840;
  const formats = [
    { id: "webp", label: "WebP", mime: "image/webp", lossy: true },
    { id: "jpeg", label: "JPEG", mime: "image/jpeg", lossy: true },
    { id: "png", label: "PNG", mime: "image/png", lossy: false },
  ] as const;
  type FormatId = (typeof formats)[number]["id"];

  let { locale }: { locale: Locale } = $props();
  const ui = $derived(homeContent[locale].lab);

  let section: HTMLElement;
  let viewer: HTMLElement;
  let sourceCanvas: HTMLCanvasElement;
  let outputCanvas: HTMLCanvasElement;

  let ready = $state(false);
  let format = $state<FormatId>("webp");
  let quality = $state(62);
  let split = $state(50);
  let baselineBytes = $state(0);
  let outputBytes = $state(0);
  let elapsed = $state(0);
  let unsupported = $state<FormatId[]>([]);
  let dragging = $state(false);

  const active = $derived(formats.find((item) => item.id === format)!);
  // 首次编码完成前 outputBytes 为 0, 此时不能把"省了 100%"显示出来。
  const measured = $derived(ready && baselineBytes > 0 && outputBytes > 0);
  const saved = $derived(
    measured ? Math.max(0, Math.round((1 - outputBytes / baselineBytes) * 100)) : 0,
  );
  const outputShare = $derived(
    baselineBytes > 0 ? Math.min(100, Math.max(1.5, (outputBytes / baselineBytes) * 100)) : 100,
  );

  function formatBytes(bytes: number) {
    if (!bytes) return "—";
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 102400 ? 1 : 0)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  }

  function toBlob(mime: string, level: number) {
    return new Promise<Blob | null>((resolve) => sourceCanvas.toBlob(resolve, mime, level));
  }

  let running = false;
  let queued = false;

  async function encode() {
    if (!ready) return;
    if (running) {
      queued = true;
      return;
    }

    running = true;
    const target = active;
    const startedAt = performance.now();

    try {
      const blob = await toBlob(target.mime, quality / 100);
      if (blob && blob.type === target.mime) {
        const bitmap = await createImageBitmap(blob);
        outputCanvas.getContext("2d")?.drawImage(bitmap, 0, 0, SIZE, SIZE);
        bitmap.close();
        outputBytes = blob.size;
        elapsed = Math.round(performance.now() - startedAt);
      }
    } finally {
      running = false;
      if (queued) {
        queued = false;
        void encode();
      }
    }
  }

  async function prepare() {
    const image = new Image();
    image.decoding = "async";
    image.src = SAMPLE;
    await image.decode();

    const context = sourceCanvas.getContext("2d");
    if (!context) return;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, SIZE, SIZE);
    outputCanvas.getContext("2d")?.drawImage(sourceCanvas, 0, 0);

    const baseline = await toBlob("image/png", 1);
    baselineBytes = baseline?.size ?? 0;

    const missing: FormatId[] = [];
    for (const item of formats) {
      if (!item.lossy) continue;
      const probe = await toBlob(item.mime, 0.5);
      if (probe?.type !== item.mime) missing.push(item.id);
    }
    unsupported = missing;
    if (missing.includes(format)) format = "jpeg";
    ready = true;
  }

  $effect(() => {
    // Re-encode whenever the format or quality changes.
    void [format, quality, ready];
    void encode();
  });

  function moveSplit(event: PointerEvent) {
    const box = viewer.getBoundingClientRect();
    split = Math.min(100, Math.max(0, ((event.clientX - box.left) / box.width) * 100));
  }

  function startDrag(event: PointerEvent) {
    dragging = true;
    viewer.setPointerCapture(event.pointerId);
    moveSplit(event);
  }

  function endDrag() {
    dragging = false;
  }

  onMount(() => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        void prepare().catch(() => {
          ready = false;
        });
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(section);
    return () => observer.disconnect();
  });
</script>

<section
  class="home-lab home-container"
  id="lab"
  aria-labelledby="home-lab-title"
  bind:this={section}
>
  <div class="home-lab-intro" data-reveal>
    <p class="home-eyebrow">{ui.eyebrow}</p>
    <h2 id="home-lab-title">{ui.title}</h2>
    <p>{ui.body}</p>
  </div>

  <div class="home-lab-bench" data-reveal>
    <div
      class="home-lab-viewer"
      class:is-ready={ready}
      class:is-dragging={dragging}
      style:--split={`${split}%`}
      role="group"
      aria-label={ui.compareLabel}
      bind:this={viewer}
      onpointerdown={startDrag}
      onpointermove={(event) => dragging && moveSplit(event)}
      onpointerup={endDrag}
      onpointercancel={endDrag}
    >
      <canvas class="home-lab-source" width={SIZE} height={SIZE} bind:this={sourceCanvas}></canvas>
      <canvas class="home-lab-output" width={SIZE} height={SIZE} bind:this={outputCanvas}></canvas>
      <span class="home-lab-tag home-lab-tag-source" translate="no">{ui.original} · PNG</span>
      <span class="home-lab-tag home-lab-tag-output" translate="no">
        {active.label}{active.lossy ? ` · Q${quality}` : ""}
      </span>
      <span class="home-lab-divider" aria-hidden="true"><i></i></span>
      <input
        class="home-lab-split"
        type="range"
        min="0"
        max="100"
        step="1"
        aria-label={ui.compareLabel}
        bind:value={split}
      />
    </div>

    <div class="home-lab-panel">
      <fieldset class="home-lab-formats">
        <legend>{ui.formatLabel}</legend>
        <div>
          {#each formats as item (item.id)}
            <label class:disabled={unsupported.includes(item.id)}>
              <input
                type="radio"
                name="home-lab-format"
                value={item.id}
                disabled={unsupported.includes(item.id)}
                bind:group={format}
              />
              <span translate="no">{item.label}</span>
            </label>
          {/each}
        </div>
      </fieldset>

      <label class="home-lab-quality" class:disabled={!active.lossy}>
        <span>
          {ui.qualityLabel}
          <output translate="no">{active.lossy ? quality : ui.lossless}</output>
        </span>
        <input
          type="range"
          min="5"
          max="100"
          step="1"
          disabled={!active.lossy}
          style:--fill={`${((quality - 5) / 95) * 100}%`}
          bind:value={quality}
        />
      </label>

      <div class="home-lab-result" aria-live="polite" aria-atomic="true">
        <p class="home-lab-saved">
          <strong translate="no">{measured ? `−${saved}%` : "—"}</strong>
          <span>{ui.saved}</span>
        </p>
        <dl>
          <div>
            <dt>{ui.baseline}</dt>
            <dd translate="no">{formatBytes(baselineBytes)}</dd>
            <i aria-hidden="true"></i>
          </div>
          <div class="home-lab-bar-output" style:--share={`${outputShare}%`}>
            <dt>{ui.output}</dt>
            <dd translate="no">{formatBytes(outputBytes)}</dd>
            <i aria-hidden="true"></i>
          </div>
        </dl>
        <p class="home-lab-meta">
          <span translate="no">{SIZE} × {SIZE} px</span>
          <span>{ui.time} <b translate="no">{measured ? `${elapsed} ms` : "—"}</b></span>
          <span>{ui.uploaded} <b translate="no">0 B</b></span>
        </p>
      </div>

      <a class="home-lab-cta" href={links.webApp}>
        {ui.cta}<ArrowRight size={16} strokeWidth={2.2} aria-hidden="true" />
      </a>
      <p class="home-lab-note">{ui.note}</p>
    </div>
  </div>
</section>

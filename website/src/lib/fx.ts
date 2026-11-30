// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

// Homepage motion. Everything here is progressive enhancement: the page is complete without it,
// and every inline style goes through the CSSOM because the site CSP forbids style attributes.

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const finePointer = () => window.matchMedia("(hover: hover) and (pointer: fine)").matches;

const DECODE_STEPS = [56, 34, 20, 12, 7, 4];
const DECODE_STEP_MS = 95;

/** Resolves an image from coarse blocks to full detail, the way a progressive decode looks. */
function decodeIn(host: HTMLElement, image: HTMLImageElement) {
  const width = Math.min(image.offsetWidth, 1280);
  const height = Math.round((width * image.naturalHeight) / image.naturalWidth);
  if (!width || !height) {
    host.classList.add("is-decoded");
    return;
  }

  const overlay = document.createElement("canvas");
  const scratch = document.createElement("canvas");
  const overlayContext = overlay.getContext("2d");
  const scratchContext = scratch.getContext("2d");
  if (!overlayContext || !scratchContext) {
    host.classList.add("is-decoded");
    return;
  }

  const imageStyle = getComputedStyle(image);
  overlay.className = "fx-decode";
  overlay.setAttribute("aria-hidden", "true");
  overlay.width = width;
  overlay.height = height;
  overlay.style.left = `${image.offsetLeft}px`;
  overlay.style.top = `${image.offsetTop}px`;
  overlay.style.width = `${image.offsetWidth}px`;
  overlay.style.height = `${image.offsetHeight}px`;
  overlay.style.objectFit = imageStyle.objectFit;
  overlay.style.objectPosition = imageStyle.objectPosition;
  overlayContext.imageSmoothingEnabled = false;

  const paint = (block: number) => {
    scratch.width = Math.max(1, Math.ceil(width / block));
    scratch.height = Math.max(1, Math.ceil(height / block));
    scratchContext.drawImage(image, 0, 0, scratch.width, scratch.height);
    overlayContext.imageSmoothingEnabled = false;
    overlayContext.clearRect(0, 0, width, height);
    overlayContext.drawImage(scratch, 0, 0, scratch.width, scratch.height, 0, 0, width, height);
  };

  paint(DECODE_STEPS[0]);
  host.append(overlay);
  host.classList.add("is-decoded");

  let step = 1;
  const timer = window.setInterval(() => {
    if (step < DECODE_STEPS.length) {
      paint(DECODE_STEPS[step]);
      step += 1;
      return;
    }

    window.clearInterval(timer);
    overlay.classList.add("is-done");
    window.setTimeout(() => overlay.remove(), 320);
  }, DECODE_STEP_MS);
}

function whenImageReady(image: HTMLImageElement, run: () => void) {
  if (image.complete && image.naturalWidth > 0) {
    run();
    return;
  }

  image.addEventListener("load", run, { once: true });
  image.addEventListener("error", run, { once: true });
}

/**
 * Page-level motion: scroll reveals, pixel-decode image entrances, cursor spotlights, the header
 * scroll state, and the current-section marker in the primary navigation.
 */
export function homeMotion(root: HTMLElement) {
  const still = reducedMotion();
  const cleanups: Array<() => void> = [];

  if (!still) {
    for (const group of root.querySelectorAll<HTMLElement>("[data-stagger]")) {
      Array.from(group.children).forEach((child, index) => {
        (child as HTMLElement).dataset.reveal ??= "";
        (child as HTMLElement).style.setProperty("--reveal-i", String(Math.min(index, 8)));
      });
    }

    const revealObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add("is-in");
          revealObserver.unobserve(entry.target);
        }
      },
      { rootMargin: "0px 0px -7% 0px", threshold: 0.08 },
    );
    for (const element of root.querySelectorAll("[data-reveal]")) revealObserver.observe(element);
    cleanups.push(() => revealObserver.disconnect());

    const decodeObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          decodeObserver.unobserve(entry.target);
          const host = entry.target as HTMLElement;
          const image = host.querySelector("img");
          if (!image) continue;
          whenImageReady(image, () => decodeIn(host, image));
        }
      },
      { rootMargin: "0px 0px -4% 0px" },
    );
    for (const host of root.querySelectorAll<HTMLElement>("[data-decode]")) {
      if (getComputedStyle(host).position === "static") host.classList.add("fx-decode-host");
      decodeObserver.observe(host);
    }
    cleanups.push(() => decodeObserver.disconnect());

    root.classList.add("fx-ready");
  }

  if (finePointer() && !still) {
    const onPointerMove = (event: PointerEvent) => {
      const card = (event.target as Element | null)?.closest<HTMLElement>("[data-spotlight]");
      if (!card) return;
      const box = card.getBoundingClientRect();
      card.style.setProperty("--spot-x", `${event.clientX - box.left}px`);
      card.style.setProperty("--spot-y", `${event.clientY - box.top}px`);
    };
    root.addEventListener("pointermove", onPointerMove, { passive: true });
    cleanups.push(() => root.removeEventListener("pointermove", onPointerMove));
  }

  const header = root.querySelector<HTMLElement>(".home-header");
  const stage = root.querySelector<HTMLElement>(".home-hero-stage");
  let frame = 0;
  const syncScroll = () => {
    frame = 0;
    const scrollable = document.documentElement.scrollHeight - window.innerHeight;
    header?.classList.toggle("is-scrolled", window.scrollY > 24);
    header?.style.setProperty(
      "--scroll-progress",
      scrollable > 0 ? (window.scrollY / scrollable).toFixed(4) : "0",
    );

    if (stage && !still) {
      const box = stage.getBoundingClientRect();
      const travelled = (window.innerHeight - box.top) / (window.innerHeight + box.height);
      stage.style.setProperty("--stage-p", Math.min(1, Math.max(0, travelled)).toFixed(4));
    }
  };
  const onScroll = () => {
    frame ||= window.requestAnimationFrame(syncScroll);
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll, { passive: true });
  syncScroll();
  cleanups.push(() => {
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onScroll);
    window.cancelAnimationFrame(frame);
  });

  const sectionLinks = new Map<Element, HTMLAnchorElement>();
  for (const link of root.querySelectorAll<HTMLAnchorElement>('.home-nav a[href^="#"]')) {
    const section = root.querySelector(`main > ${link.getAttribute("href")}`);
    if (section) sectionLinks.set(section, link);
  }
  const sections = root.querySelectorAll("main > *");
  const sectionObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        for (const link of sectionLinks.values()) link.removeAttribute("aria-current");
        sectionLinks.get(entry.target)?.setAttribute("aria-current", "location");
      }
    },
    { rootMargin: "-45% 0px -50% 0px" },
  );
  for (const section of sections) sectionObserver.observe(section);
  cleanups.push(() => sectionObserver.disconnect());

  return {
    destroy() {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

const CELL = 22;
const REACH = 190;

/**
 * A field of pixels behind the hero copy. Cells breathe on a slow wave and resolve to full size
 * near the cursor, then decay. The centre stays clear so the headline keeps its contrast.
 */
export function pixelField(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  if (!context) return {};

  const still = reducedMotion();
  let width = 0;
  let height = 0;
  let columns = 0;
  let rows = 0;
  let energy = new Float32Array(0);
  let seed = new Float32Array(0);
  let pointerX = -9999;
  let pointerY = -9999;
  let frame = 0;
  let visible = true;

  const resize = () => {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    columns = Math.ceil(width / CELL) + 1;
    rows = Math.ceil(height / CELL) + 1;
    energy = new Float32Array(columns * rows);
    seed = new Float32Array(columns * rows);
    for (let index = 0; index < seed.length; index += 1) seed[index] = Math.random();
    if (still) draw(0);
  };

  const draw = (time: number) => {
    context.clearRect(0, 0, width, height);
    const centreX = width / 2;
    const offsetX = (width % CELL) / 2;

    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const index = row * columns + column;
        const x = column * CELL + offsetX;
        const y = row * CELL;

        // Clear an ellipse around the headline; density rises toward the edges and the base.
        const dx = (x - centreX) / (width * 0.5);
        const dy = (y - height * 0.42) / (height * 0.62);
        const edge = Math.min(1, Math.max(0, (Math.hypot(dx, dy) - 0.52) / 0.6));
        const wave = 0.5 + 0.5 * Math.sin(time * 0.0007 + column * 0.31 + row * 0.47);
        const ambient = edge * (0.2 + 0.62 * seed[index] * wave);

        const distance = Math.hypot(x - pointerX, y - pointerY);
        if (distance < REACH) {
          energy[index] = Math.max(energy[index], (1 - distance / REACH) ** 1.6);
        }
        const lift = energy[index];
        energy[index] *= 0.94;

        const level = Math.min(1, ambient + lift);
        if (level < 0.035) continue;

        const size = 2 + level * (CELL - 7);
        const alpha = 0.1 + level * 0.34;
        context.fillStyle =
          lift > 0.45 ? `rgb(50 106 57 / ${alpha})` : `rgb(100 162 87 / ${alpha})`;
        context.fillRect(x - size / 2, y - size / 2, size, size);
      }
    }
  };

  const loop = (time: number) => {
    frame = 0;
    if (!visible || document.hidden) return;
    draw(time);
    frame = window.requestAnimationFrame(loop);
  };
  const start = () => {
    if (!still && !frame) frame = window.requestAnimationFrame(loop);
  };

  const onPointerMove = (event: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    pointerX = event.clientX - box.left;
    pointerY = event.clientY - box.top;
  };
  const onPointerLeave = () => {
    pointerX = -9999;
    pointerY = -9999;
  };

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas);
  const visibilityObserver = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    start();
  });
  visibilityObserver.observe(canvas);
  document.addEventListener("visibilitychange", start);
  if (finePointer() && !still) {
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", onPointerLeave);
  }

  return {
    destroy() {
      window.cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      visibilityObserver.disconnect();
      document.removeEventListener("visibilitychange", start);
      window.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener("pointerleave", onPointerLeave);
    },
  };
}

export type TvTarget = "gtv" | "samsung";
export type ParseSource = "a11y" | "ocr" | "gemini" | "window";
export type DirectionKey = "up" | "down" | "left" | "right";

export type Bounds = [number, number, number, number];

export interface ScreenItem {
  ref: string;
  label: string;
  subtitle?: string;
  focused: boolean;
  selected?: boolean;
  checked?: boolean;
  clickable?: boolean;
  bounds: Bounds;
  center: [number, number];
  resourceId?: string;
}

export interface ScreenState {
  target: TvTarget;
  source: ParseSource;
  app?: string;
  window?: string;
  title?: string;
  focused?: string;
  scrollable: boolean;
  items: ScreenItem[];
  fingerprint: string;
}

export interface RawOcrItem {
  text: string;
  confidence: number;
  bounds: Bounds;
  bgLum: number;
  wideBgLum?: number;
  alphaRatio?: number;
  avgAlpha?: number;
}

export interface RawOcrOutput {
  width: number;
  height: number;
  items: RawOcrItem[];
}

export interface NavPlan {
  action: "ok" | "key" | "scroll";
  key?: DirectionKey;
  count: number;
  reason: string;
}

interface XmlNode {
  attrs: Record<string, string>;
  children: XmlNode[];
}

const BOUNDS_RE = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/;

function unescapeXml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
}

function parseBounds(raw: string | undefined): Bounds {
  if (!raw) return [0, 0, 0, 0];
  const m = BOUNDS_RE.exec(raw);
  if (!m) return [0, 0, 0, 0];
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

function centerOf(bounds: Bounds): [number, number] {
  return [Math.round((bounds[0] + bounds[2]) / 2), Math.round((bounds[1] + bounds[3]) / 2)];
}

export function scaleNormalizedBounds(raw: number[], width = 1920, height = 1080): Bounds {
  const nums = raw.map((n) => Math.max(0, Number(n) || 0));
  const [a, b, c, d] = [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
  const alreadyPixels = a > 1000 || b > 1000 || c > 1000 || d > 1000;
  if (alreadyPixels) {
    return [Math.round(a), Math.round(b), Math.round(c), Math.round(d)];
  }
  return [
    Math.round((a / 1000) * width),
    Math.round((b / 1000) * height),
    Math.round((c / 1000) * width),
    Math.round((d / 1000) * height),
  ];
}

function parseAttrs(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrString)) !== null) {
    attrs[match[1]] = unescapeXml(match[2]);
  }
  return attrs;
}

function parseNodeTree(xml: string): XmlNode[] {
  const roots: XmlNode[] = [];
  const stack: XmlNode[] = [];
  const tagRe = /<(\/?)node\b([^>]*?)(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const isClosing = match[1] === "/";
    const attrText = match[2];
    const isSelfClosing = match[3] === "/";
    if (isClosing) {
      stack.pop();
      continue;
    }
    const node: XmlNode = { attrs: parseAttrs(attrText), children: [] };
    const parent = stack.at(-1);
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
    if (!isSelfClosing) {
      stack.push(node);
    }
  }
  return roots;
}

function cleanText(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function collectSubtreeInfo(node: XmlNode): {
  texts: string[];
  focused: boolean;
  selected: boolean;
  checked?: boolean;
} {
  const directTexts: string[] = [];
  const contentDescs: string[] = [];
  let focused = node.attrs.focused === "true";
  let selected = node.attrs.selected === "true";
  let checked: boolean | undefined =
    node.attrs.checkable === "true" ? node.attrs.checked === "true" : undefined;

  const visit = (curr: XmlNode) => {
    if (curr.attrs.focused === "true") focused = true;
    if (curr.attrs.selected === "true") selected = true;
    if (curr.attrs.checkable === "true" && checked === undefined) {
      checked = curr.attrs.checked === "true";
    }
    const text = cleanText(curr.attrs.text);
    const desc = cleanText(curr.attrs["content-desc"]);
    if (text && !directTexts.includes(text)) directTexts.push(text);
    if (desc && !contentDescs.includes(desc)) contentDescs.push(desc);
    for (const child of curr.children) {
      visit(child);
    }
  };
  visit(node);

  // Prefer visible text nodes over generic icon content-descriptions (e.g. "Header icon").
  const texts = directTexts.length > 0 ? directTexts : contentDescs;
  return { texts, focused, selected, checked };
}

function isContainerInteractive(node: XmlNode): boolean {
  const focusable = node.attrs.focusable === "true";
  const clickable = node.attrs.clickable === "true";
  const scrollable = node.attrs.scrollable === "true";
  if (scrollable) return false;
  return focusable || clickable;
}

function hasInteractiveChild(node: XmlNode): boolean {
  for (const child of node.children) {
    if (
      (isContainerInteractive(child) && collectSubtreeInfo(child).texts.length > 0) ||
      hasInteractiveChild(child)
    ) {
      return true;
    }
  }
  return false;
}

export function buildFingerprint(
  focused: string | undefined,
  items: Pick<ScreenItem, "label" | "subtitle" | "focused">[],
): string {
  return [
    `F:${focused ?? ""}`,
    ...items.slice(0, 24).map((it) => `${it.focused ? "*" : ""}${it.label}|${it.subtitle ?? ""}`),
  ].join("\n");
}

function sortReadingOrder<T extends { bounds: Bounds }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const ay = (a.bounds[1] + a.bounds[3]) / 2;
    const by = (b.bounds[1] + b.bounds[3]) / 2;
    if (Math.abs(ay - by) > 22) return ay - by;
    return a.bounds[0] - b.bounds[0];
  });
}

export function parseAndroidUiXml(
  xml: string,
  meta: { app?: string; window?: string } = {},
): ScreenState {
  const roots = parseNodeTree(xml);
  let scrollable = false;
  let detectedPkg = meta.app;
  const rawItems: Omit<ScreenItem, "ref">[] = [];
  const headerCandidates: { text: string; bounds: Bounds }[] = [];

  const walk = (node: XmlNode) => {
    if (!detectedPkg && node.attrs.package) {
      detectedPkg = node.attrs.package;
    }
    if (node.attrs.scrollable === "true") {
      scrollable = true;
    }

    const bounds = parseBounds(node.attrs.bounds);
    const width = bounds[2] - bounds[0];
    const height = bounds[3] - bounds[1];

    // Treat leaf-most interactive containers as semantic menu items so row titles + summaries stay grouped.
    if (
      isContainerInteractive(node) &&
      !hasInteractiveChild(node) &&
      width > 0 &&
      height > 0 &&
      !(width >= 1880 && height >= 1040)
    ) {
      const info = collectSubtreeInfo(node);
      if (info.texts.length > 0) {
        rawItems.push({
          label: info.texts[0],
          subtitle: info.texts.length > 1 ? info.texts.slice(1).join(" · ") : undefined,
          focused: info.focused,
          selected: info.selected || undefined,
          checked: info.checked,
          clickable: node.attrs.clickable === "true" || undefined,
          bounds,
          center: centerOf(bounds),
          resourceId: node.attrs["resource-id"] || undefined,
        });
        return;
      }
    }

    if (node.children.length === 0) {
      const text = cleanText(node.attrs.text) || cleanText(node.attrs["content-desc"]);
      if (text && width > 0 && height > 0) {
        const resId = node.attrs["resource-id"] ?? "";
        if (/title|header|breadcrumb/i.test(resId) || bounds[1] < 220) {
          headerCandidates.push({ text, bounds });
        }
        if (isContainerInteractive(node)) {
          rawItems.push({
            label: text,
            focused: node.attrs.focused === "true",
            selected: node.attrs.selected === "true" || undefined,
            checked: node.attrs.checkable === "true" ? node.attrs.checked === "true" : undefined,
            clickable: node.attrs.clickable === "true" || undefined,
            bounds,
            center: centerOf(bounds),
            resourceId: resId || undefined,
          });
        }
      }
      return;
    }

    for (const child of node.children) {
      walk(child);
    }
  };

  for (const root of roots) walk(root);

  const ordered = sortReadingOrder(rawItems);
  const items: ScreenItem[] = ordered.map((item, idx) => ({
    ...item,
    ref: `@e${idx + 1}`,
  }));

  const focusedItem = items.find((i) => i.focused) ?? items.find((i) => i.selected);
  const title = headerCandidates.sort((a, b) => a.bounds[1] - b.bounds[1])[0]?.text;

  return {
    target: "gtv",
    source: "a11y",
    app: detectedPkg,
    window: meta.window,
    title,
    focused: focusedItem?.label,
    scrollable,
    items,
    fingerprint: buildFingerprint(focusedItem?.label, items),
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function parseOcrScreen(
  raw: RawOcrOutput,
  meta: { target: TvTarget; app?: string; window?: string },
): ScreenState {
  const initialValid = raw.items.filter((it) => {
    const text = cleanText(it.text);
    if (!text) return false;
    if (text.length === 1 && !/[0-9<>]/.test(text)) return false;
    if (it.confidence < 0.35) return false;
    const w = it.bounds[2] - it.bounds[0];
    const h = it.bounds[3] - it.bounds[1];
    return w >= 6 && h >= 8;
  });

  // Drop translucent background bleed-through (e.g. HDMI movie posters behind Samsung OSD panes)
  // whenever solid opaque OSD items are present on the same frame.
  const hasOpaqueOsd = initialValid.some((it) => (it.avgAlpha ?? 1) >= 0.72);
  const valid = hasOpaqueOsd
    ? initialValid.filter((it) => (it.avgAlpha ?? 1) >= 0.5 && (it.alphaRatio ?? 1) >= 0.5)
    : initialValid;

  const lums = valid.map((it) => it.bgLum);
  const medLum = median(lums);
  const minLum = lums.length > 0 ? Math.min(...lums) : 0;
  const maxLum = lums.length > 0 ? Math.max(...lums) : 0;
  const brightCount = valid.filter(
    (it) => Math.max(it.bgLum, it.wideBgLum ?? it.bgLum) >= 0.65,
  ).length;

  const isFocusedByLum = (it: RawOcrItem): boolean => {
    const effLum = Math.max(it.bgLum, it.wideBgLum ?? it.bgLum);
    // Dark UI with a bright focus pill (works even on 2-row screens where 50% of items share the pill).
    if (
      minLum < 0.35 &&
      effLum >= 0.65 &&
      effLum - minLum >= 0.35 &&
      brightCount <= Math.ceil(valid.length / 2)
    ) {
      return true;
    }
    if (medLum < 0.45 && effLum >= 0.62 && effLum - medLum >= 0.3) return true;
    // Light UI with a dark inverted focus pill.
    if (maxLum > 0.7 && medLum > 0.65 && it.bgLum <= 0.28 && medLum - it.bgLum >= 0.35) return true;
    return false;
  };

  const sorted = sortReadingOrder(valid);
  const items: ScreenItem[] = [];

  for (const curr of sorted) {
    const text = cleanText(curr.text);
    const focused = isFocusedByLum(curr);
    const prev = items.at(-1);
    const cy = (curr.bounds[1] + curr.bounds[3]) / 2;

    if (prev) {
      const prevCy = prev.center[1];
      const sameRow = Math.abs(cy - prevCy) <= 20;
      const horizontalGap = curr.bounds[0] - prev.bounds[2];
      // Attach right-column setting values (same focus state, far right on same row) as subtitle.
      const isRightColumnValue =
        sameRow &&
        prev.focused === focused &&
        horizontalGap > 180 &&
        prev.bounds[0] < raw.width * 0.55 &&
        curr.bounds[0] > raw.width * 0.52;

      // Merge stacked title + subtitle lines sharing the same focused highlight card/pill.
      const verticalGap = curr.bounds[1] - prev.bounds[3];
      const sameFocusedCard =
        prev.focused &&
        focused &&
        !sameRow &&
        verticalGap >= -6 &&
        verticalGap <= 28 &&
        Math.abs(curr.bounds[0] - prev.bounds[0]) <= 50;

      if (isRightColumnValue || sameFocusedCard) {
        prev.subtitle = prev.subtitle ? `${prev.subtitle} ${text}` : text;
        prev.bounds = [
          Math.min(prev.bounds[0], curr.bounds[0]),
          Math.min(prev.bounds[1], curr.bounds[1]),
          Math.max(prev.bounds[2], curr.bounds[2]),
          Math.max(prev.bounds[3], curr.bounds[3]),
        ];
        prev.center = centerOf(prev.bounds);
        continue;
      }
    }

    items.push({
      ref: `@e${items.length + 1}`,
      label: text,
      focused,
      bounds: curr.bounds,
      center: centerOf(curr.bounds),
    });
  }

  const focusedItem = items.find((it) => it.focused);

  return {
    target: meta.target,
    source: "ocr",
    app: meta.app,
    window: meta.window,
    focused: focusedItem?.label,
    scrollable: items.length >= 4,
    items,
    fingerprint: buildFingerprint(focusedItem?.label, items),
  };
}

function normalizeQuery(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function matchScreenItem(items: ScreenItem[], query: string): ScreenItem | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;

  if (/^@e\d+$/i.test(trimmed)) {
    return items.find((it) => it.ref.toLowerCase() === trimmed.toLowerCase());
  }

  const qNorm = normalizeQuery(trimmed);
  if (!qNorm) return undefined;

  let best: { item: ScreenItem; score: number } | undefined;
  const wordRe = new RegExp(`(^| )${qNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`);

  for (const item of items) {
    const labelNorm = normalizeQuery(item.label);
    const subNorm = normalizeQuery(item.subtitle ?? "");
    const combined = subNorm ? `${labelNorm} ${subNorm}` : labelNorm;
    let score = 0;

    if (labelNorm === qNorm) score = 100;
    else if (combined === qNorm) score = 95;
    else if (labelNorm.startsWith(qNorm)) score = 85;
    else if (wordRe.test(labelNorm)) score = 75;
    else if (labelNorm.includes(qNorm)) score = 65;
    else if (qNorm.length >= 4 && qNorm.includes(labelNorm) && labelNorm.length >= 4) score = 55;
    else if (subNorm && wordRe.test(subNorm)) score = 45;
    else if (subNorm && subNorm.includes(qNorm)) score = 35;

    if (score > 0) {
      if (
        !best ||
        score > best.score ||
        (score === best.score && item.label.length < best.item.label.length)
      ) {
        best = { item, score };
      }
    }
  }

  return best?.item;
}

function sameColumn(a: ScreenItem, b: ScreenItem): boolean {
  const overlap = Math.min(a.bounds[2], b.bounds[2]) - Math.max(a.bounds[0], b.bounds[0]);
  return overlap > 0 || Math.abs(a.center[0] - b.center[0]) <= 140;
}

export function planDirectionStep(screen: ScreenState, target: ScreenItem): NavPlan {
  if (target.focused) {
    return { action: "ok", count: 1, reason: `"${target.label}" is already focused` };
  }

  const focused = screen.items.find((it) => it.focused);
  if (!focused) {
    return {
      action: "key",
      key: "down",
      count: 1,
      reason: "no focused item detected; nudge focus",
    };
  }

  const [fx, fy] = focused.center;
  const [tx, ty] = target.center;
  const dx = tx - fx;
  const dy = ty - fy;

  const focusedHeight = Math.max(24, focused.bounds[3] - focused.bounds[1]);
  const targetHeight = Math.max(24, target.bounds[3] - target.bounds[1]);
  const rowTolerance = Math.max(28, Math.round(Math.min(focusedHeight, targetHeight) * 0.8));

  if (Math.abs(dy) <= rowTolerance) {
    const minX = Math.min(fx, tx);
    const maxX = Math.max(fx, tx);
    const between = screen.items.filter(
      (it) =>
        it.ref !== focused.ref &&
        it.ref !== target.ref &&
        Math.abs(it.center[1] - fy) <= rowTolerance &&
        it.center[0] > minX + 12 &&
        it.center[0] < maxX - 12,
    ).length;
    const count = Math.min(10, between + 1);
    return {
      action: "key",
      key: dx > 0 ? "right" : "left",
      count,
      reason: `same row as "${focused.label}", move ${dx > 0 ? "right" : "left"} x${count} toward "${target.label}"`,
    };
  }

  // Distinct side-by-side panes (e.g. left sidebar vs right settings column): cross pane first.
  const horizontalOverlap =
    Math.min(focused.bounds[2], target.bounds[2]) - Math.max(focused.bounds[0], target.bounds[0]);
  if (horizontalOverlap < -120 && Math.abs(dx) > 260) {
    return {
      action: "key",
      key: dx > 0 ? "right" : "left",
      count: 1,
      reason: `"${target.label}" is in ${dx > 0 ? "right" : "left"} pane from "${focused.label}"`,
    };
  }

  // Same vertical column: count intermediate rows so we can jump in one batched burst instead of dumping each step.
  const minY = Math.min(fy, ty);
  const maxY = Math.max(fy, ty);
  let count = 1;
  if (sameColumn(focused, target)) {
    const intermediateYs: number[] = [];
    for (const it of screen.items) {
      if (it.ref === focused.ref || it.ref === target.ref) continue;
      if (!sameColumn(it, target)) continue;
      const iy = it.center[1];
      if (iy <= minY + 18 || iy >= maxY - 18) continue;
      if (!intermediateYs.some((y) => Math.abs(y - iy) <= 22)) {
        intermediateYs.push(iy);
      }
    }
    count = Math.min(12, intermediateYs.length + 1);
  }

  return {
    action: "key",
    key: dy > 0 ? "down" : "up",
    count,
    reason: `move ${dy > 0 ? "down" : "up"} x${count} from "${focused.label}" toward "${target.label}"`,
  };
}

export function formatScreenText(screen: ScreenState, opts: { raw?: boolean } = {}): string {
  const headerParts = [`[${screen.target} | ${screen.source}]`];
  if (screen.app) headerParts.push(screen.app);
  if (screen.window && screen.window !== screen.app) headerParts.push(`(${screen.window})`);
  if (screen.title) headerParts.push(`— ${screen.title}`);

  const lines: string[] = [headerParts.join(" ")];
  lines.push(`Focus: ${screen.focused ?? "(none)"}`);
  lines.push(`Items (${screen.items.length}${screen.scrollable ? ", scrollable" : ""}):`);

  for (const item of screen.items) {
    const mark = item.focused ? "*" : " ";
    const check = item.checked === undefined ? "" : item.checked ? " [ON]" : " [OFF]";
    const sub = item.subtitle ? ` — ${item.subtitle}` : "";
    const coords = opts.raw ? ` [${item.bounds.join(",")}]` : "";
    lines.push(`${mark} ${item.ref.padEnd(4)} ${item.label}${sub}${check}${coords}`);
  }

  return lines.join("\n");
}

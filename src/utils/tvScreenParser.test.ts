import { describe, expect, test } from "bun:test";

import {
  matchScreenItem,
  parseAndroidUiXml,
  parseOcrScreen,
  planDirectionStep,
  scaleNormalizedBounds,
} from "./tvScreenParser";

describe("parseAndroidUiXml", () => {
  test("groups focusable row title, summary, and toggle switch into one semantic item", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node text="" package="com.android.tv.settings" scrollable="true" focusable="false" clickable="false" bounds="[0,0][1920,1080]">
    <node text="" resource-id="com.android.tv.settings:id/decor_title" focusable="false" clickable="false" bounds="[120,80][600,140]">
      <node text="Display &amp; Sound" focusable="false" clickable="false" bounds="[120,80][600,140]" />
    </node>
    <node text="" focusable="true" focused="true" clickable="true" bounds="[100,200][900,300]">
      <node text="Match content frame rate" focusable="false" clickable="false" bounds="[120,210][700,250]" />
      <node text="Seamless" focusable="false" clickable="false" bounds="[120,255][700,290]" />
    </node>
    <node text="" focusable="true" focused="false" clickable="true" bounds="[100,310][900,410]">
      <node text="System sounds" focusable="false" clickable="false" bounds="[120,330][700,380]" />
      <node text="" checkable="true" checked="true" focusable="false" clickable="false" bounds="[800,330][880,380]" />
    </node>
  </node>
</hierarchy>`;

    const screen = parseAndroidUiXml(xml);
    expect(screen.title).toBe("Display & Sound");
    expect(screen.scrollable).toBe(true);
    expect(screen.focused).toBe("Match content frame rate");
    expect(screen.items).toHaveLength(2);
    expect(screen.items[0]).toMatchObject({
      ref: "@e1",
      label: "Match content frame rate",
      subtitle: "Seamless",
      focused: true,
    });
    expect(screen.items[1]).toMatchObject({
      ref: "@e2",
      label: "System sounds",
      checked: true,
      focused: false,
    });
  });

  test("prefers visible descendant text over generic icon content-desc", () => {
    const xml = `<hierarchy rotation="0">
  <node text="" focusable="true" focused="true" clickable="true" bounds="[40,300][300,380]">
    <node text="" content-desc="Header icon" focusable="false" clickable="false" bounds="[50,315][90,355]" />
    <node text="Subscriptions" focusable="false" clickable="false" bounds="[100,315][280,355]" />
  </node>
</hierarchy>`;

    const screen = parseAndroidUiXml(xml);
    expect(screen.focused).toBe("Subscriptions");
    expect(screen.items[0]).toMatchObject({ label: "Subscriptions", subtitle: undefined });
  });
});

describe("parseOcrScreen", () => {
  test("detects bright focus pill on dark Samsung settings without merging adjacent horizontal buttons", () => {
    const screen = parseOcrScreen(
      {
        width: 1920,
        height: 1080,
        items: [
          { text: "Network Status", confidence: 1, bounds: [204, 438, 385, 460], bgLum: 1.0 },
          { text: "Restart", confidence: 1, bounds: [452, 438, 541, 463], bgLum: 0.078 },
          { text: "Picture", confidence: 1, bounds: [204, 539, 301, 564], bgLum: 0.096 },
          { text: "Sound", confidence: 1, bounds: [204, 642, 293, 667], bgLum: 0.094 },
          { text: "Advanced Features", confidence: 1, bounds: [207, 848, 460, 876], bgLum: 0.091 },
        ],
      },
      { target: "samsung", app: "org.tizen.menu" },
    );

    expect(screen.focused).toBe("Network Status");
    expect(screen.items.map((i) => i.label)).toEqual([
      "Network Status",
      "Restart",
      "Picture",
      "Sound",
      "Advanced Features",
    ]);
    expect(screen.items.filter((i) => i.focused).map((i) => i.label)).toEqual(["Network Status"]);
  });

  test("attaches right-column setting values to left-column labels when unfocused together", () => {
    const screen = parseOcrScreen(
      {
        width: 1920,
        height: 1080,
        items: [
          { text: "Picture Mode", confidence: 1, bounds: [200, 300, 420, 330], bgLum: 0.1 },
          { text: "Filmmaker Mode", confidence: 1, bounds: [1200, 302, 1480, 330], bgLum: 0.1 },
          { text: "Brightness", confidence: 1, bounds: [200, 400, 380, 430], bgLum: 0.95 },
          { text: "20", confidence: 1, bounds: [1200, 402, 1240, 430], bgLum: 0.95 },
        ],
      },
      { target: "samsung" },
    );

    expect(screen.items).toHaveLength(2);
    expect(screen.items[0]).toMatchObject({ label: "Picture Mode", subtitle: "Filmmaker Mode" });
    expect(screen.items[1]).toMatchObject({ label: "Brightness", subtitle: "20", focused: true });
  });

  test("merges stacked title and subtitle lines inside the same focused Samsung highlight card", () => {
    const screen = parseOcrScreen(
      {
        width: 1920,
        height: 1080,
        items: [
          { text: "Picture", confidence: 1, bounds: [204, 520, 310, 550], bgLum: 0.96 },
          {
            text: "Picture Mode • Smart Calibration",
            confidence: 1,
            bounds: [204, 558, 520, 580],
            bgLum: 0.95,
          },
          { text: "Sound", confidence: 1, bounds: [204, 642, 293, 667], bgLum: 0.09 },
          { text: "Connections", confidence: 1, bounds: [206, 743, 372, 773], bgLum: 0.09 },
        ],
      },
      { target: "samsung" },
    );

    expect(screen.focused).toBe("Picture");
    expect(screen.items).toHaveLength(3);
    expect(screen.items[0]).toMatchObject({
      label: "Picture",
      subtitle: "Picture Mode • Smart Calibration",
      focused: true,
    });
  });

  test("filters translucent background bleed-through when opaque OSD menu items are present", () => {
    const screen = parseOcrScreen(
      {
        width: 1920,
        height: 1080,
        items: [
          {
            text: "Picture",
            confidence: 1,
            bounds: [200, 300, 350, 330],
            bgLum: 0.95,
            avgAlpha: 0.96,
            alphaRatio: 1,
          },
          {
            text: "Sound",
            confidence: 1,
            bounds: [200, 400, 340, 430],
            bgLum: 0.1,
            avgAlpha: 0.94,
            alphaRatio: 1,
          },
          {
            text: "THE POLAR EXPRESS",
            confidence: 0.9,
            bounds: [1200, 600, 1550, 640],
            bgLum: 0.4,
            avgAlpha: 0.22,
            alphaRatio: 0.3,
          },
        ],
      },
      { target: "samsung" },
    );

    expect(screen.items.map((i) => i.label)).toEqual(["Picture", "Sound"]);
  });
});

describe("matchScreenItem, scaleNormalizedBounds, and batched planDirectionStep", () => {
  test("scales Gemini 0..1000 normalized boxes into 1920x1080 pixels while passing pixel boxes through", () => {
    expect(scaleNormalizedBounds([500, 500, 1000, 1000], 1920, 1080)).toEqual([
      960, 540, 1920, 1080,
    ]);
    expect(scaleNormalizedBounds([1200, 300, 1500, 360], 1920, 1080)).toEqual([
      1200, 300, 1500, 360,
    ]);
  });

  test("batches multi-row vertical and horizontal jumps in one move", () => {
    const screen = parseOcrScreen(
      {
        width: 1920,
        height: 1080,
        items: [
          { text: "Network Status", confidence: 1, bounds: [204, 438, 385, 460], bgLum: 1.0 },
          { text: "Restart", confidence: 1, bounds: [452, 438, 541, 463], bgLum: 0.08 },
          { text: "Picture", confidence: 1, bounds: [204, 539, 301, 564], bgLum: 0.09 },
          { text: "Sound", confidence: 1, bounds: [204, 642, 293, 667], bgLum: 0.09 },
          { text: "Connections", confidence: 1, bounds: [204, 745, 371, 770], bgLum: 0.09 },
          { text: "Advanced Features", confidence: 1, bounds: [204, 848, 460, 876], bgLum: 0.09 },
          { text: "Picture Mode", confidence: 1, bounds: [900, 539, 1120, 564], bgLum: 0.09 },
        ],
      },
      { target: "samsung" },
    );

    const advanced = matchScreenItem(screen.items, "Advanced Features");
    expect(planDirectionStep(screen, advanced!)).toMatchObject({
      action: "key",
      key: "down",
      count: 4,
    });

    const restart = matchScreenItem(screen.items, "restart");
    expect(planDirectionStep(screen, restart!)).toMatchObject({
      action: "key",
      key: "right",
      count: 1,
    });

    const rightPane = matchScreenItem(screen.items, "Picture Mode");
    expect(planDirectionStep(screen, rightPane!)).toMatchObject({
      action: "key",
      key: "right",
      count: 1,
    });

    const current = matchScreenItem(screen.items, "@e1");
    expect(planDirectionStep(screen, current!)).toMatchObject({ action: "ok", count: 1 });
  });
});

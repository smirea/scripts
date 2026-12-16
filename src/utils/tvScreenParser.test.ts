import { describe, expect, test } from "bun:test";

import {
  matchScreenItem,
  parseAndroidUiXml,
  parseOcrScreen,
  planDirectionStep,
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
});

describe("matchScreenItem and planDirectionStep", () => {
  test("prefers exact matches over substring matches and plans horizontal, vertical, and pane steps", () => {
    const screen = parseOcrScreen(
      {
        width: 1920,
        height: 1080,
        items: [
          { text: "Network Status", confidence: 1, bounds: [204, 438, 385, 460], bgLum: 1.0 },
          { text: "Restart", confidence: 1, bounds: [452, 438, 541, 463], bgLum: 0.08 },
          { text: "Picture", confidence: 1, bounds: [204, 539, 301, 564], bgLum: 0.09 },
          { text: "Picture Mode", confidence: 1, bounds: [900, 539, 1120, 564], bgLum: 0.09 },
        ],
      },
      { target: "samsung" },
    );

    const picture = matchScreenItem(screen.items, "picture");
    expect(picture?.label).toBe("Picture");

    const restart = matchScreenItem(screen.items, "restart");
    expect(planDirectionStep(screen, restart!)).toMatchObject({ action: "key", key: "right" });
    expect(planDirectionStep(screen, picture!)).toMatchObject({ action: "key", key: "down" });

    const rightPane = matchScreenItem(screen.items, "Picture Mode");
    expect(planDirectionStep(screen, rightPane!)).toMatchObject({ action: "key", key: "right" });

    const current = matchScreenItem(screen.items, "@e1");
    expect(planDirectionStep(screen, current!)).toMatchObject({ action: "ok" });
  });
});

import { expect, test } from "bun:test";
import { parseSearchPage } from "./airbnb";

const suggested = { checkin: "2027-01-03", checkout: "2027-01-08" };
const card = {
  demandStayListing: { id: btoa("DemandStayListing:1208771654844419757") },
  listingParamOverrides: suggested,
  structuredDisplayPrice: { primaryLine: { accessibilityLabel: "$500 for 5 nights" } },
};
const url = new URL("https://www.airbnb.com/s/homes?query=Mexico+City&adults=3");

function page(dates: Record<string, string>) {
  const results = {
    filters: {
      filterState: Object.entries(dates).map(([key, dateValue]) => ({ key, value: { dateValue } })),
    },
    searchResults: [card],
  };
  return {
    niobeClientData: [["StaysSearch", { data: { presentation: { staysSearch: { results } } } }]],
  };
}

test("a fixed-date search never quotes a stay for alternative dates", () => {
  const dates = { checkin: "2027-01-02", checkout: "2027-01-04" };
  const fixed = new URL(url);
  for (const [key, value] of Object.entries(dates)) fixed.searchParams.set(key, value);
  expect(() => parseSearchPage(page({}), fixed)).toThrow();
  expect(parseSearchPage(page(dates), fixed).listings).toHaveLength(0);
});

test("a flexible quote links to the suggested dates for the requested party", () => {
  const [stay] = parseSearchPage(page({}), url).listings;
  const link = new URL(stay.url);
  expect(link.pathname).toBe("/rooms/1208771654844419757");
  expect(Object.fromEntries(link.searchParams)).toMatchObject({
    check_in: suggested.checkin,
    check_out: suggested.checkout,
    adults: "3",
  });
});

import { expect, test } from "bun:test";
import { parseCheckoutQuote, parseListingTarget, parseSearchPage } from "./airbnb";

const suggested = { checkin: "2027-01-03", checkout: "2027-01-08" };
const card = {
  demandStayListing: { id: btoa("DemandStayListing:1208771654844419757") },
  listingParamOverrides: suggested,
  structuredDisplayPrice: { primaryLine: { accessibilityLabel: "$500 for 5 nights" } },
};
const url = new URL("https://www.airbnb.com/s/homes?query=Mexico+City&adults=3");

function page(dates: Record<string, string>, cards = [card]) {
  const results = {
    filters: {
      filterState: Object.entries(dates).map(([key, dateValue]) => ({ key, value: { dateValue } })),
    },
    searchResults: cards,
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

test("search pricing separates taxes, fees, and pre-tax subtotals from tax-inclusive cards", () => {
  const taxedCard = {
    demandStayListing: { id: btoa("DemandStayListing:1699311533249962466") },
    listingParamOverrides: suggested,
    structuredDisplayPrice: {
      primaryLine: { accessibilityLabel: "$1,100\u00a0USD total, originally $1,348\u00a0USD" },
      explanationData: {
        priceDetails: [
          {
            __typename: "DisplayPriceExplanationLineGroup",
            items: [
              {
                __typename: "DefaultExplanationLineItem",
                description: "6 nights x $151.50\u00a0USD",
                priceString: "$909.00\u00a0USD",
              },
              {
                __typename: "DefaultExplanationLineItem",
                description: "Taxes",
                priceString: "$190.89\u00a0USD",
              },
            ],
          },
          {
            __typename: "DisplayPriceExplanationLineGroup",
            items: [
              {
                __typename: "HighlightExplanationLineItem",
                description: "Total",
                priceString: "$1,099.89\u00a0USD",
                originalPriceString: "$1,347.39\u00a0USD",
                accessibilityLabel: "$1,099.89\u00a0USD total, originally $1,347.39\u00a0USD",
              },
            ],
          },
        ],
      },
    },
  };
  const noTaxCard = {
    demandStayListing: { id: btoa("DemandStayListing:744874562795501728") },
    listingParamOverrides: suggested,
    structuredDisplayPrice: {
      primaryLine: { accessibilityLabel: "$754\u00a0USD total" },
      explanationData: {
        priceDetails: [
          {
            __typename: "DisplayPriceExplanationLineGroup",
            items: [
              {
                __typename: "DefaultExplanationLineItem",
                description: "4 nights x $188.48\u00a0USD",
                priceString: "$753.93\u00a0USD",
              },
            ],
          },
        ],
      },
    },
  };
  const preTaxCard = {
    demandStayListing: { id: btoa("DemandStayListing:49142012") },
    listingParamOverrides: suggested,
    structuredDisplayPrice: {
      primaryLine: { accessibilityLabel: "$656 for 6 nights" },
      explanationData: {
        priceDetails: [
          {
            __typename: "DisplayPriceExplanationLineGroup",
            items: [
              {
                __typename: "HighlightExplanationLineItem",
                description: "Price after discount",
                priceString: "$655.58",
                accessibilityLabel: "$655.58 total before taxes",
              },
            ],
          },
        ],
      },
    },
  };

  const [taxed, noTax, preTax] = parseSearchPage(
    page({}, [taxedCard, noTaxCard, preTaxCard]),
    url,
  ).listings;

  expect(taxed.pricing).toMatchObject({
    total: 1099.89,
    beforeTaxes: 909,
    taxes: 190.89,
    taxesIncluded: true,
    originalTotal: 1347.39,
  });
  expect(noTax.pricing).toMatchObject({
    total: 753.93,
    beforeTaxes: 753.93,
    taxes: 0,
    taxesIncluded: true,
  });
  expect(preTax.pricing).toMatchObject({
    total: 655.58,
    beforeTaxes: 655.58,
    taxes: null,
    taxesIncluded: false,
  });
});

test("checkout quote extracts individual taxes, pass-through fees, and cancellation tiers", () => {
  const bookUrl = new URL(
    "https://www.airbnb.com/book/stays/44003713?checkin=2027-01-02&checkout=2027-01-08&numberOfAdults=3&numberOfGuests=3&currency=USD",
  );
  const state = {
    niobeClientData: [
      [
        "stayCheckout:{}",
        {
          data: {
            presentation: {
              stayCheckout: {
                sections: {
                  sectionConfiguration: {
                    data: [
                      {
                        sectionId: "PRODUCT_DETAILS",
                        sectionData: {
                          listingDetails: { title: "Roma Apt", rating: "4.88 (502)" },
                          cancellationPolicy: {
                            title: "Free cancellation",
                            tieredPricingModal: {
                              defaultOptionId: 51,
                              tieredPricingOptions: [
                                { id: 51, title: "Non-refundable · $880.93 total" },
                                { id: 3, title: "Refundable · $976.08 total" },
                              ],
                            },
                          },
                          descriptions: [],
                        },
                      },
                    ],
                  },
                  temporaryQuickPayData: {
                    bootstrapPayments: {
                      paymentPlanSchedule: {
                        priceSchedule: {
                          displayPaymentPeriods: null,
                          priceItems: [
                            {
                              type: "PAY_NOW",
                              localizedTitle: "Due today",
                              total: { amountMicros: "789090000", currency: "USD" },
                            },
                            {
                              type: "PAY_OFFLINE",
                              localizedTitle: "Due to host at property",
                              total: { amountMicros: "91840000", currency: "USD" },
                            },
                          ],
                        },
                      },
                      productPriceBreakdown: {
                        priceBreakdown: {
                          priceItems: [
                            {
                              type: "ACCOMMODATION",
                              localizedTitle: "6 nights x $106.03",
                              total: { amountMicros: "636200000", currency: "USD" },
                            },
                            {
                              type: "TAXES",
                              localizedTitle: "Taxes",
                              total: { amountMicros: "152890000", currency: "USD" },
                              nestedPriceItems: [
                                {
                                  localizedExplanation:
                                    "Taxes on accommodation such as Occupancy Tax, VAT, or GST. May also include tourism fees.\n$116.49 VAT on Accommodation (Mexico)\n$36.40 Impuesto Sobre Hospedaje - 5%",
                                },
                              ],
                            },
                            {
                              type: "PASS_THROUGH_RESORT",
                              localizedTitle: "Resort fee",
                              total: { amountMicros: "91840000", currency: "USD" },
                            },
                          ],
                          total: {
                            type: "TOTAL",
                            total: { amountMicros: "880930000", currency: "USD" },
                            supplementaryLabel: "$880.93 including taxes",
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      ],
    ],
  };

  const quote = parseCheckoutQuote(state, {
    id: "44003713",
    checkin: "2027-01-02",
    checkout: "2027-01-08",
    adults: 3,
    children: 0,
    infants: 0,
    pets: 0,
    bookUrl,
  });

  expect(quote.pricing).toMatchObject({
    total: 880.93,
    beforeTaxes: 728.04,
    taxes: 152.89,
    taxesAddedAtCheckout: true,
    dueNow: 789.09,
    dueAtProperty: 91.84,
  });
  expect(quote.pricing.items[1]?.taxDetails).toEqual([
    { label: "VAT on Accommodation (Mexico)", amount: 116.49 },
    { label: "Impuesto Sobre Hospedaje - 5%", amount: 36.4 },
  ]);
  expect(quote.cancellation?.options).toMatchObject([
    { id: 51, selected: true, total: 880.93 },
    { id: 3, selected: false, total: 976.08 },
  ]);
});

test("multi-period checkout quotes sum every payment period instead of only due today", () => {
  const bookUrl = new URL(
    "https://www.airbnb.com/book/stays/12345?checkin=2027-02-01&checkout=2027-03-03&numberOfAdults=2&numberOfGuests=2&currency=USD",
  );
  const state = {
    niobeClientData: [
      [
        "stayCheckout:{}",
        {
          data: {
            presentation: {
              stayCheckout: {
                sections: {
                  sectionConfiguration: {
                    data: [{ sectionId: "PRODUCT_DETAILS", sectionData: { descriptions: [] } }],
                  },
                  temporaryQuickPayData: {
                    bootstrapPayments: {
                      paymentPlanSchedule: {
                        priceSchedule: {
                          displayPaymentPeriods: [
                            {
                              dueDate: "2026-12-22T14:00:00Z",
                              displayPriceItems: [
                                {
                                  type: "ACCOMMODATION",
                                  localizedTitle: "Feb 1 – Mar 1 (28 nights)",
                                  total: { amountMicros: "1413530000", currency: "USD" },
                                },
                              ],
                              paymentPeriodTotalPriceItem: {
                                type: "TOTAL",
                                localizedTitle: "Due today",
                                total: { amountMicros: "1413530000", currency: "USD" },
                              },
                            },
                            {
                              dueDate: "2027-02-19T11:59:59Z",
                              displayPriceItems: [
                                {
                                  type: "ACCOMMODATION",
                                  localizedTitle: "Mar 1 – Mar 3 (2 nights)",
                                  total: { amountMicros: "99930000", currency: "USD" },
                                },
                              ],
                              paymentPeriodTotalPriceItem: {
                                type: "TOTAL",
                                localizedTitle: "Charged Feb 19, 2027",
                                total: { amountMicros: "99930000", currency: "USD" },
                              },
                            },
                          ],
                        },
                      },
                      productPriceBreakdown: {
                        priceBreakdown: {
                          priceItems: [],
                          total: {
                            type: "TOTAL",
                            localizedTitle: "Due today",
                            total: { amountMicros: "1413530000", currency: "USD" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      ],
    ],
  };

  const quote = parseCheckoutQuote(state, {
    id: "12345",
    checkin: "2027-02-01",
    checkout: "2027-03-03",
    adults: 2,
    children: 0,
    infants: 0,
    pets: 0,
    bookUrl,
  });

  expect(quote.pricing).toMatchObject({
    total: 1513.46,
    beforeTaxes: 1513.46,
    taxes: 0,
    taxesAddedAtCheckout: false,
    dueNow: 1413.53,
    dueAtProperty: 0,
  });
});

test("quote listing target parses both numeric IDs and Airbnb URLs with dates and guests", () => {
  expect(parseListingTarget("44003713")).toEqual({ id: "44003713" });
  expect(
    parseListingTarget(
      "https://www.airbnb.com/rooms/44003713?check_in=2027-01-02&check_out=2027-01-08&adults=3&children=1",
    ),
  ).toEqual({
    id: "44003713",
    checkin: "2027-01-02",
    checkout: "2027-01-08",
    adults: 3,
    children: 1,
    infants: undefined,
    pets: undefined,
  });
  expect(() => parseListingTarget("https://example.com/rooms/44003713")).toThrow();
});

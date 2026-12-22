#!/usr/bin/env bun
import { createScript } from "./src/utils/createScript";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { cachedJson, latestChunk, REFRESH_OPTION, startRawCache } from "./src/utils/rawCache";

const ORIGIN = "https://www.airbnb.com";
// Airbnb's US domain hides taxes in search cards; airbnb.ca with currency=USD returns the exact
// checkout-matching all-in total and itemized tax breakdown in English USD.
const SEARCH_ORIGIN = "https://www.airbnb.ca";
const QUERIES = {
  WishlistIndexPageQuery: "b8b421d802c399b55fb6ac1111014807a454184ad38f198365beb7836c018c18",
  WishlistDetailPageDataQuery: "5f6b671df39f7e5c9ffc249e202d303d71ae50ed46992749740e465c9890801a",
  ReservationTripIdQuery: "10cf039494ea9e4bd4c17730769d87330507a0c7961dffc5a4503eceb8762acc",
  TripDetailsQuery: "6f13e0c1fc266717018b6c9495e9037dc2631afef81ec06bcdfacc71bde64d48",
  TripListQuery: "df014f46481f7983138aecade25270a79e4f6794a850052deeb4bc93d30fa051",
} as const;
type RecordValue = Record<string, any>;

if (import.meta.main) {
  void searchCli()
    .option("refresh-session", {
      type: "boolean",
      default: false,
      describe: "Refresh Chrome credentials for reservations and wishlists only.",
    })
    .command(
      "reservations [code]",
      "Read current/upcoming stays, or a reservation by confirmation code, as Markdown.",
      (command) =>
        command.positional("code", {
          type: "string",
          describe: "Airbnb confirmation code, including past reservations.",
        }),
      async (args) => {
        if (args.code && !/^[A-Z0-9]{8,12}$/i.test(args.code))
          throw new Error("Use an Airbnb confirmation code.");
        console.log(
          await reservations(await createClient(args.refreshSession), args.code?.toUpperCase()),
        );
      },
    )
    .command(
      "wishlists [id]",
      "Read all wishlists, or a wishlist with saved listings, notes, and votes, as Markdown.",
      (command) =>
        command.positional("id", {
          type: "string",
          describe: "Numeric wishlist ID from the list output or Airbnb URL.",
        }),
      async (args) => {
        if (args.id && !/^\d+$/.test(args.id)) throw new Error("Use a numeric wishlist ID.");
        console.log(await wishlists(await createClient(args.refreshSession), args.id));
      },
    )
    .demandCommand(1, "Choose search, quote, reservations or wishlists.")
    .parseAsync();
}

// The Travellers VM registers only these signed-out commands and has no account credentials.
export function searchCli() {
  return createScript("airbnb")
    .command(
      "search <destination>",
      "Find stays without signing in, with all-in totals and tax breakdowns. Omit both dates for suggested dates.",
      (command) =>
        command
          .positional("destination", {
            type: "string",
            demandOption: true,
            describe: "City, neighborhood or region",
          })
          .option("checkin", { type: "string", describe: "Arrival (YYYY-MM-DD)" })
          .option("checkout", { type: "string", describe: "Departure (YYYY-MM-DD)" })
          .option("adults", { type: "number", default: 1, describe: "Adult guests" })
          .option("bedrooms", { type: "number", describe: "Minimum bedrooms" })
          .option("beds", { type: "number", describe: "Minimum beds" })
          .option("entire-home", { type: "boolean", describe: "Only entire homes" })
          .option("max-price", {
            type: "number",
            describe:
              "Airbnb nightly pre-tax price cap in USD (results show all-in totals with taxes)",
          })
          .option("limit", {
            type: "number",
            describe: "Maximum matches, fetching more pages if needed (default: first page)",
          })
          .option("json", {
            type: "boolean",
            describe:
              "Return structured listings with pricing breakdowns and approximate coordinates",
          })
          .option("refresh", REFRESH_OPTION),
      async (args) => {
        const destination = args.destination.trim();
        if (!destination) throw new Error('Enter a destination, e.g. airbnb search "Mexico City".');
        const { checkin, checkout, adults, bedrooms, beds, maxPrice, limit } = args;
        const url = new URL("/s/homes", ORIGIN);
        url.searchParams.set("query", destination);
        url.searchParams.set("currency", "USD");
        if (checkin !== undefined || checkout !== undefined) {
          if (!validDate(checkin) || !validDate(checkout) || checkout <= checkin)
            throw new Error("Provide both --checkin and a later --checkout as YYYY-MM-DD.");
          url.searchParams.set("checkin", checkin);
          url.searchParams.set("checkout", checkout);
        }
        for (const [flag, key, value] of [
          ["adults", "adults", adults],
          ["bedrooms", "min_bedrooms", bedrooms],
          ["beds", "min_beds", beds],
          ["max-price", "price_max", maxPrice],
          ["limit", "", limit],
        ] as const) {
          if (value === undefined) continue;
          if (!Number.isSafeInteger(value) || value < 1)
            throw new Error(`Use a positive whole number for --${flag}.`);
          if (key) url.searchParams.set(key, String(value));
        }
        if (args.entireHome) url.searchParams.set("room_types[]", "Entire home/apt");
        startRawCache(args);
        const matches = await searchStays(url, limit);
        if (args.json) return console.log(JSON.stringify(matches));
        console.log(
          `[Airbnb · ${md(destination)}](${url}) · ${adults} adult${adults === 1 ? "" : "s"} · ${checkin ? `${checkin} → ${checkout}` : "suggested dates"} · USD (all-in with taxes)\n`,
        );
        if (!matches.length)
          console.log("No matching stays. Try different dates or fewer filters.");
        for (const stay of matches) {
          const summary = [
            stay.location,
            !checkin && stay.checkin && `${stay.checkin} → ${stay.checkout}`,
            stay.price,
            stay.rating,
            stay.details,
            stay.cancellation,
          ];
          console.log(
            `- [${md(stay.name)}](${stay.url}) · ${summary.filter(Boolean).map(md).join(" · ")}`,
          );
        }
      },
    )
    .command(
      "quote <listing>",
      "Get the exact checkout price breakdown (taxes, fees, due at property, cancellation tiers) without signing in.",
      (command) =>
        command
          .positional("listing", {
            type: "string",
            demandOption: true,
            describe: "Numeric Airbnb listing ID or listing/book URL",
          })
          .option("checkin", {
            type: "string",
            describe: "Arrival (YYYY-MM-DD); optional if already in the listing URL",
          })
          .option("checkout", {
            type: "string",
            describe: "Departure (YYYY-MM-DD); optional if already in the listing URL",
          })
          .option("adults", { type: "number", describe: "Adult guests (default: URL value or 1)" })
          .option("children", { type: "number", describe: "Child guests ages 2–12 (default: 0)" })
          .option("infants", { type: "number", describe: "Infants under 2 (default: 0)" })
          .option("pets", { type: "number", describe: "Pets (default: 0)" })
          .option("json", {
            type: "boolean",
            describe: "Return structured checkout quote JSON",
          })
          .option("refresh", REFRESH_OPTION),
      async (args) => {
        const target = parseListingTarget(args.listing);
        const checkin = args.checkin ?? target.checkin;
        const checkout = args.checkout ?? target.checkout;
        if (!validDate(checkin) || !validDate(checkout) || checkout <= checkin)
          throw new Error(
            "Provide both --checkin and a later --checkout as YYYY-MM-DD (or pass an Airbnb listing URL with check_in and check_out).",
          );
        const adults = args.adults ?? target.adults ?? 1;
        const children = args.children ?? target.children ?? 0;
        const infants = args.infants ?? target.infants ?? 0;
        const pets = args.pets ?? target.pets ?? 0;
        if (!Number.isSafeInteger(adults) || adults < 1)
          throw new Error("Use a positive whole number for --adults.");
        for (const [flag, value] of [
          ["children", children],
          ["infants", infants],
          ["pets", pets],
        ] as const) {
          if (!Number.isSafeInteger(value) || value < 0)
            throw new Error(`Use a non-negative whole number for --${flag}.`);
        }
        startRawCache(args);
        const quote = await quoteStay({
          id: target.id,
          checkin,
          checkout,
          adults,
          children,
          infants,
          pets,
        });
        if (args.json) return console.log(JSON.stringify(quote));
        console.log(formatQuoteMarkdown(quote));
      },
    );
}

function validDate(date?: string): date is string {
  return !!date && /^\d{4}-\d\d-\d\d$/.test(date) && new Date(date).toJSON()?.slice(0, 10) === date;
}

async function searchStays(url: URL, limit?: number) {
  const page = new URL(`${url.pathname}${url.search}`, SEARCH_ORIGIN);
  const matches = new Map<string, ReturnType<typeof searchListing>>();
  for (let index = 0; ; index++) {
    // Prices and availability never settle. Keep the latest response for each page.
    const state = await cachedJson(latestChunk(`airbnb/search/page-${index + 1}`), async () => {
      const response = await fetch(page, { signal: AbortSignal.timeout(30_000) }).catch((error) => {
        throw new Error(
          `Airbnb search failed (${error.message}). Check your connection and try again.`,
        );
      });
      if (!response.ok)
        throw new Error(
          `Airbnb search returned HTTP ${response.status}. Try again later or open ${url}.`,
        );
      return scriptJson(await response.text(), "data-deferred-state-0");
    });
    const { listings, cursors } = parseSearchPage(state, url);
    const before = matches.size;
    for (const stay of listings) {
      matches.set(stay.id, stay);
      if (matches.size === limit) break;
    }
    const next = cursors?.[index + 1];
    if (!limit || matches.size >= limit || matches.size === before || !next) break;
    page.searchParams.set("cursor", next);
  }
  return [...matches.values()];
}

export interface SearchPriceItem {
  description: string;
  amount: number;
  originalAmount?: number;
  isTax: boolean;
}

export interface SearchPricing {
  currency: "USD";
  period: "stay" | "monthly";
  total: number | null;
  beforeTaxes: number | null;
  taxes: number | null;
  taxesIncluded: boolean;
  originalTotal?: number;
  items: SearchPriceItem[];
  notes?: string[];
}

export interface CheckoutTaxDetail {
  label: string;
  amount: number;
}

export interface CheckoutPriceItem {
  type: string;
  title: string;
  amount: number;
  originalAmount?: number;
  isTax: boolean;
  dueAtProperty: boolean;
  taxDetails?: CheckoutTaxDetail[];
  notes?: string[];
}

export interface CheckoutPaymentEntry {
  type: string;
  title: string;
  amount: number;
  dueDate?: string;
  disclaimer?: string;
}

export interface CheckoutCancellationOption {
  id: number;
  selected: boolean;
  title: string;
  total?: number;
  description?: string;
}

export interface StayQuote {
  id: string;
  name: string;
  checkin: string;
  checkout: string;
  nights: number;
  guests: string;
  rating?: string;
  badge?: string;
  url: string;
  bookUrl: string;
  pricing: {
    currency: string;
    total: number;
    beforeTaxes: number;
    taxes: number;
    taxesAddedAtCheckout: boolean;
    taxesLabel?: string;
    dueNow: number;
    dueAtProperty: number;
    items: CheckoutPriceItem[];
    informationalItems?: CheckoutPriceItem[];
    paymentSchedule: CheckoutPaymentEntry[];
    warning?: string;
  };
  cancellation?: {
    title?: string;
    subtitle?: string;
    options?: CheckoutCancellationOption[];
  };
}

export function parseListingTarget(input: string): {
  id: string;
  checkin?: string;
  checkout?: string;
  adults?: number;
  children?: number;
  infants?: number;
  pets?: number;
} {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) return { id: trimmed };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      "Pass a numeric Airbnb listing ID or listing URL, e.g. airbnb quote 44003713 --checkin 2027-01-02 --checkout 2027-01-08.",
    );
  }
  const id = parsed.pathname.match(/^\/(?:rooms|book\/stays)\/(\d+)(?:\/|$)/)?.[1];
  if (!/(?:^|\.)airbnb\.[a-z.]+$/i.test(parsed.hostname) || !id) {
    throw new Error(
      "Pass a numeric Airbnb listing ID or an Airbnb /rooms/<id> or /book/stays/<id> URL.",
    );
  }
  const intParam = (...keys: string[]) => {
    for (const key of keys) {
      const value = parsed.searchParams.get(key);
      if (value && /^\d+$/.test(value)) return Number(value);
    }
    return undefined;
  };
  return {
    id,
    checkin: parsed.searchParams.get("check_in") ?? parsed.searchParams.get("checkin") ?? undefined,
    checkout:
      parsed.searchParams.get("check_out") ?? parsed.searchParams.get("checkout") ?? undefined,
    adults: intParam("adults", "numberOfAdults"),
    children: intParam("children", "numberOfChildren"),
    infants: intParam("infants", "numberOfInfants"),
    pets: intParam("pets", "numberOfPets"),
  };
}

export function parseSearchPage(state: RecordValue, url: URL) {
  const results = state.niobeClientData?.find(
    ([, entry]: [string, RecordValue]) => entry.data?.presentation?.staysSearch,
  )?.[1].data.presentation.staysSearch.results;
  if (!Array.isArray(results?.searchResults))
    throw new Error(
      `Airbnb did not return stay results. Check ${url} for verification or a changed page format.`,
    );

  // Airbnb may drop invalid dates entirely or mix in cards for nearby dates.
  const query = url.searchParams;
  const requested = ["checkin", "checkout"].filter((key) => query.has(key));
  for (const key of requested) {
    const applied = results.filters?.filterState?.find((filter: RecordValue) => filter.key === key);
    if (applied?.value?.dateValue !== query.get(key))
      throw new Error(
        "Airbnb did not apply the requested dates. Check --checkin and --checkout or omit both for flexible dates.",
      );
  }
  const listings = (results.searchResults as RecordValue[])
    .map((card) => searchListing(card, query))
    .filter(
      (stay) =>
        !requested.length ||
        (stay.checkin === query.get("checkin") && stay.checkout === query.get("checkout")),
    );
  return { listings, cursors: results.paginationInfo?.pageCursors as string[] | undefined };
}

function searchListing(card: RecordValue, query: URLSearchParams) {
  const listing = card.demandStayListing;
  const id = rawId(listing?.id ?? "");
  const link = new URL(`/rooms/${id}`, ORIGIN);
  // Undated searches quote different sample dates per listing.
  const checkin = card.listingParamOverrides?.checkin ?? query.get("checkin");
  const checkout = card.listingParamOverrides?.checkout ?? query.get("checkout");
  if (checkin && checkout) {
    link.searchParams.set("check_in", checkin);
    link.searchParams.set("check_out", checkout);
  }
  link.searchParams.set("adults", query.get("adults")!);
  link.searchParams.set("currency", "USD");
  const { label, pricing } = parseSearchPrice(card.structuredDisplayPrice);
  return {
    id,
    name:
      card.nameLocalized?.localizedStringWithTranslationPreference ?? card.subtitle ?? card.title,
    location: card.title,
    checkin,
    checkout,
    price: label,
    pricing,
    rating: card.avgRatingLocalized,
    details: card.structuredContent?.primaryLine?.map((line: RecordValue) => line.body).join(", "),
    cancellation: card.paymentMessages?.find(
      (message: RecordValue) => message.type === "FREE_CANCELLATION_HIGHLIGHT",
    )?.text,
    latitude: listing.location?.coordinate?.latitude,
    longitude: listing.location?.coordinate?.longitude,
    url: link.href,
  };
}

function parseSearchPrice(structured: RecordValue | undefined): {
  label: string | undefined;
  pricing: SearchPricing | undefined;
} {
  const primary = structured?.primaryLine;
  const primaryLabel =
    typeof primary?.accessibilityLabel === "string"
      ? normalizeSpaces(primary.accessibilityLabel)
      : undefined;
  const details = structured?.explanationData?.priceDetails;
  if (!Array.isArray(details) || !details.length) {
    const total = parseUsd(primary?.discountedPrice ?? primary?.price) ?? null;
    const originalTotal = parseUsd(primary?.originalPrice);
    if (!primaryLabel && total === null) return { label: undefined, pricing: undefined };
    return {
      label: primaryLabel,
      pricing: {
        currency: "USD",
        period: /\bmonthly\b/i.test(primaryLabel ?? "") ? "monthly" : "stay",
        total,
        beforeTaxes: total,
        taxes: null,
        taxesIncluded: false,
        ...(originalTotal !== undefined ? { originalTotal } : {}),
        items: [],
      },
    };
  }

  const items: SearchPriceItem[] = [];
  const notes: string[] = [];
  let highlight: RecordValue | undefined;
  for (const group of details as RecordValue[]) {
    if (group?.__typename === "DisplayPriceExplanationDisclaimer" && group.content) {
      notes.push(normalizeSpaces(String(group.content)));
      continue;
    }
    if (!Array.isArray(group?.items)) continue;
    for (const item of group.items as RecordValue[]) {
      if (item?.__typename === "HighlightExplanationLineItem") {
        highlight = item;
        continue;
      }
      const amount = parseUsd(item?.priceString);
      if (amount === undefined || typeof item?.description !== "string") continue;
      const description = normalizeSpaces(item.description);
      const originalAmount = parseUsd(item.originalPriceString);
      items.push({
        description,
        amount,
        ...(originalAmount !== undefined ? { originalAmount } : {}),
        isTax: /\btax(?:es)?\b/i.test(description),
      });
    }
  }

  const highlightLabel =
    typeof highlight?.accessibilityLabel === "string"
      ? normalizeSpaces(highlight.accessibilityLabel)
      : "";
  const period: "stay" | "monthly" =
    /\bmonthly\b/i.test(String(highlight?.description ?? "")) ||
    /\bmonthly\b/i.test(primaryLabel ?? "")
      ? "monthly"
      : "stay";
  const explicitlyBeforeTaxes =
    /\bbefore taxes\b/i.test(highlightLabel) || /\bbefore taxes\b/i.test(primaryLabel ?? "");
  const taxesIncluded =
    !explicitlyBeforeTaxes &&
    (items.some((item) => item.isTax) ||
      /\btotal\b/i.test(highlightLabel) ||
      /\btotal\b/i.test(primaryLabel ?? "") ||
      period === "monthly");

  const total =
    parseUsd(highlight?.priceString) ??
    (items.length ? round2(items.reduce((sum, item) => sum + item.amount, 0)) : null);
  const taxes = taxesIncluded
    ? round2(items.filter((item) => item.isTax).reduce((sum, item) => sum + item.amount, 0))
    : null;
  const beforeTaxes = total === null ? null : taxesIncluded ? round2(total - (taxes ?? 0)) : total;
  const originalTotal =
    parseUsd(highlight?.originalPriceString) ?? parseUsd(primary?.originalPrice);

  const pricing: SearchPricing = {
    currency: "USD",
    period,
    total,
    beforeTaxes,
    taxes,
    taxesIncluded,
    ...(originalTotal !== undefined ? { originalTotal } : {}),
    items,
    ...(notes.length ? { notes } : {}),
  };
  return { label: formatSearchPrice(pricing) ?? primaryLabel, pricing };
}

function formatSearchPrice(pricing: SearchPricing): string | undefined {
  if (pricing.total === null) return undefined;
  const suffix = pricing.period === "monthly" ? "/mo" : " total";
  if (!pricing.taxesIncluded) {
    return `${usd(pricing.total)}${pricing.period === "monthly" ? "/mo" : ""} before taxes`;
  }
  const extraFees = pricing.items.filter(
    (item, index) => index > 0 && !item.isTax && item.amount > 0,
  );
  const feeText = extraFees.map((item) => `${usd(item.amount)} ${item.description}`).join(", ");
  if ((pricing.taxes ?? 0) > 0) {
    const taxLabel = pricing.items.some((item) => item.isTax && /\bfees?\b/i.test(item.description))
      ? "taxes & fees"
      : "taxes";
    const basePart = feeText
      ? `${usd(pricing.beforeTaxes!)} incl. ${feeText}`
      : usd(pricing.beforeTaxes!);
    return `${usd(pricing.total)}${suffix} (${basePart} + ${usd(pricing.taxes!)} ${taxLabel})`;
  }
  return feeText
    ? `${usd(pricing.total)}${suffix} (incl. ${feeText}; $0 added taxes)`
    : `${usd(pricing.total)}${suffix} ($0 added taxes)`;
}

async function quoteStay(params: {
  id: string;
  checkin: string;
  checkout: string;
  adults: number;
  children: number;
  infants: number;
  pets: number;
}): Promise<StayQuote> {
  const bookUrl = new URL(`/book/stays/${params.id}`, ORIGIN);
  bookUrl.searchParams.set("checkin", params.checkin);
  bookUrl.searchParams.set("checkout", params.checkout);
  bookUrl.searchParams.set("numberOfAdults", String(params.adults));
  if (params.children > 0) bookUrl.searchParams.set("numberOfChildren", String(params.children));
  if (params.infants > 0) bookUrl.searchParams.set("numberOfInfants", String(params.infants));
  if (params.pets > 0) bookUrl.searchParams.set("numberOfPets", String(params.pets));
  bookUrl.searchParams.set("numberOfGuests", String(params.adults + params.children));
  bookUrl.searchParams.set("currency", "USD");

  const state = await cachedJson(latestChunk(`airbnb/quote/${params.id}`), async () => {
    const response = await fetch(bookUrl, { signal: AbortSignal.timeout(30_000) }).catch(
      (error) => {
        throw new Error(
          `Airbnb quote failed (${error.message}). Check your connection and try again.`,
        );
      },
    );
    if (!response.ok)
      throw new Error(
        `Airbnb quote returned HTTP ${response.status}. Try again later or open ${bookUrl}.`,
      );
    return scriptJson(await response.text(), "data-deferred-state-0");
  });
  return parseCheckoutQuote(state, { ...params, bookUrl });
}

export function parseCheckoutQuote(
  state: RecordValue,
  params: {
    id: string;
    checkin: string;
    checkout: string;
    adults: number;
    children: number;
    infants: number;
    pets: number;
    bookUrl: URL;
  },
): StayQuote {
  const checkout = state.niobeClientData?.find(([key]: [string, RecordValue]) =>
    key.startsWith("stayCheckout"),
  )?.[1]?.data?.presentation?.stayCheckout;
  if (!checkout?.sections)
    throw new Error(
      `Airbnb did not return checkout pricing for listing ${params.id}. Open ${params.bookUrl} to verify.`,
    );

  const productDetails = checkout.sections.sectionConfiguration?.data?.find(
    (section: RecordValue) => section.sectionId === "PRODUCT_DETAILS",
  )?.sectionData;
  const descriptionErrors = (productDetails?.descriptions ?? [])
    .map((desc: RecordValue) => desc?.errorMessage?.errorTitle)
    .filter(Boolean) as string[];
  const guestLimit = (productDetails?.descriptions ?? [])
    .map((desc: RecordValue) => desc?.button?.action?.guestPickerData?.guestCountSummary)
    .find(Boolean) as string | undefined;

  const bootstrap = checkout.sections.temporaryQuickPayData?.bootstrapPayments;
  const breakdown = bootstrap?.productPriceBreakdown?.priceBreakdown;
  if (!breakdown) {
    if (descriptionErrors.length) {
      const limitHint =
        guestLimit && descriptionErrors.some((e) => /guest/i.test(e)) ? ` (${guestLimit})` : "";
      throw new Error(
        `Airbnb listing ${params.id} cannot be quoted for ${params.checkin} → ${params.checkout}: ${descriptionErrors.join("; ")}${limitHint}.`,
      );
    }
    throw new Error(
      `Airbnb listing ${params.id} was not found or is unavailable for ${params.checkin} → ${params.checkout}.`,
    );
  }

  const periods = (bootstrap?.paymentPlanSchedule?.priceSchedule?.displayPaymentPeriods ??
    []) as RecordValue[];
  let items: CheckoutPriceItem[];
  let totalMicros: number;
  let paymentSchedule: CheckoutPaymentEntry[];
  let dueNow: number;
  let dueAtProperty: number;

  if (periods.length > 0) {
    items = periods.flatMap((period) =>
      ((period.displayPriceItems ?? []) as RecordValue[])
        .map(parseCheckoutItem)
        .filter((item): item is CheckoutPriceItem => item !== undefined),
    );
    totalMicros = periods.reduce(
      (sum, period) =>
        sum + (parseMicros(period.paymentPeriodTotalPriceItem?.total?.amountMicros) ?? 0),
      0,
    );
    paymentSchedule = periods
      .map((period) => {
        const entry = period.paymentPeriodTotalPriceItem;
        const amount = parseCheckoutAmount(entry?.total);
        if (amount === undefined) return undefined;
        return {
          type: String(entry?.type ?? "TOTAL"),
          title: normalizeSpaces(String(entry?.localizedTitle ?? "Payment")),
          amount,
          ...(period.dueDate ? { dueDate: String(period.dueDate).slice(0, 10) } : {}),
        };
      })
      .filter((entry): entry is CheckoutPaymentEntry => entry !== undefined);
    dueNow = paymentSchedule[0]?.amount ?? round2(totalMicros / 1_000_000);
    dueAtProperty = round2(
      items.filter((item) => item.dueAtProperty).reduce((sum, item) => sum + item.amount, 0),
    );
  } else {
    items = ((breakdown.priceItems ?? []) as RecordValue[])
      .map(parseCheckoutItem)
      .filter((item): item is CheckoutPriceItem => item !== undefined);
    const breakdownTotal = parseMicros(breakdown.total?.total?.amountMicros);
    totalMicros =
      breakdownTotal ?? Math.round(items.reduce((sum, item) => sum + item.amount, 0) * 1_000_000);
    paymentSchedule = (
      (bootstrap?.paymentPlanSchedule?.priceSchedule?.priceItems ?? []) as RecordValue[]
    )
      .map((entry) => {
        const amount = parseCheckoutAmount(entry?.total);
        if (amount === undefined) return undefined;
        const disclaimer = entry?.explanationData?.disclaimerText;
        return {
          type: String(entry?.type ?? "PAYMENT"),
          title: normalizeSpaces(String(entry?.localizedTitle ?? "Payment")),
          amount,
          ...(disclaimer ? { disclaimer: normalizeSpaces(String(disclaimer)) } : {}),
        };
      })
      .filter((entry): entry is CheckoutPaymentEntry => entry !== undefined);
    const offlineScheduled = paymentSchedule
      .filter((entry) => entry.type === "PAY_OFFLINE")
      .reduce((sum, entry) => sum + entry.amount, 0);
    const passThroughSum = items
      .filter((item) => item.dueAtProperty)
      .reduce((sum, item) => sum + item.amount, 0);
    dueAtProperty = round2(offlineScheduled || passThroughSum);
    const payNowEntry = paymentSchedule.find((entry) => entry.type === "PAY_NOW");
    dueNow = payNowEntry ? payNowEntry.amount : round2(totalMicros / 1_000_000 - dueAtProperty);
  }

  const total = round2(totalMicros / 1_000_000);
  const taxes = round2(
    items.filter((item) => item.isTax).reduce((sum, item) => sum + item.amount, 0),
  );
  const beforeTaxes = round2(total - taxes);
  const informationalItems = ((breakdown.informationalPriceItems ?? []) as RecordValue[])
    .map(parseCheckoutItem)
    .filter((item): item is CheckoutPriceItem => item !== undefined);

  const listingDetails = productDetails?.listingDetails;
  const cancellationData = productDetails?.cancellationPolicy;
  const defaultPolicyId = cancellationData?.tieredPricingModal?.defaultOptionId;
  const cancellationOptions = (
    (cancellationData?.tieredPricingModal?.tieredPricingOptions ?? []) as RecordValue[]
  ).map((option): CheckoutCancellationOption => {
    const title = normalizeSpaces(String(option.title ?? ""));
    const totalMatch = title.match(/\$[\d,]+(?:\.\d+)?(?:\s*USD)?/i);
    const parsedTotal = totalMatch ? parseUsd(totalMatch[0]) : undefined;
    return {
      id: Number(option.id),
      selected: option.id === defaultPolicyId,
      title,
      ...(parsedTotal !== undefined ? { total: parsedTotal } : {}),
      ...(option.description ? { description: normalizeSpaces(String(option.description)) } : {}),
    };
  });

  const roomUrl = new URL(`/rooms/${params.id}`, ORIGIN);
  roomUrl.searchParams.set("check_in", params.checkin);
  roomUrl.searchParams.set("check_out", params.checkout);
  roomUrl.searchParams.set("adults", String(params.adults));
  if (params.children > 0) roomUrl.searchParams.set("children", String(params.children));
  if (params.infants > 0) roomUrl.searchParams.set("infants", String(params.infants));
  if (params.pets > 0) roomUrl.searchParams.set("pets", String(params.pets));
  roomUrl.searchParams.set("currency", "USD");

  const nights = Math.round(
    (Date.parse(`${params.checkout}T00:00:00Z`) - Date.parse(`${params.checkin}T00:00:00Z`)) /
      86_400_000,
  );
  const guestSummary =
    guests({
      numberOfAdults: params.adults,
      numberOfChildren: params.children,
      numberOfInfants: params.infants,
      numberOfPets: params.pets,
    }) ?? `${params.adults} adult${params.adults === 1 ? "" : "s"}`;

  return {
    id: params.id,
    name: normalizeSpaces(String(listingDetails?.title ?? `Listing ${params.id}`)),
    checkin: params.checkin,
    checkout: params.checkout,
    nights,
    guests: guestSummary,
    ...(listingDetails?.rating ? { rating: normalizeSpaces(String(listingDetails.rating)) } : {}),
    ...(listingDetails?.badgeText
      ? { badge: normalizeSpaces(String(listingDetails.badgeText)) }
      : {}),
    url: roomUrl.href,
    bookUrl: params.bookUrl.href,
    pricing: {
      currency: String(breakdown.total?.total?.currency ?? "USD"),
      total,
      beforeTaxes,
      taxes,
      taxesAddedAtCheckout: taxes > 0,
      ...(breakdown.total?.supplementaryLabel
        ? { taxesLabel: normalizeSpaces(String(breakdown.total.supplementaryLabel)) }
        : {}),
      dueNow,
      dueAtProperty,
      items,
      ...(informationalItems.length ? { informationalItems } : {}),
      paymentSchedule,
      ...(breakdown.warningMessage
        ? { warning: normalizeSpaces(String(breakdown.warningMessage)) }
        : {}),
    },
    ...(cancellationData
      ? {
          cancellation: {
            ...(cancellationData.title
              ? { title: normalizeSpaces(String(cancellationData.title)) }
              : {}),
            ...(cancellationData.subtitle
              ? { subtitle: normalizeSpaces(String(cancellationData.subtitle)) }
              : {}),
            ...(cancellationOptions.length ? { options: cancellationOptions } : {}),
          },
        }
      : {}),
  };
}

const GENERIC_TAX_BLURB =
  /^Taxes on accommodation such as Occupancy Tax, VAT, or GST\. May also include tourism fees\.$/i;

function parseCheckoutItem(item: RecordValue): CheckoutPriceItem | undefined {
  const amount = parseCheckoutAmount(item?.total);
  if (amount === undefined) return undefined;
  const type = String(item.type ?? "OTHER");
  const title = normalizeSpaces(String(item.localizedTitle ?? type));
  const originalAmount = parseCheckoutAmount(
    item.pricingDiscountDataForDisplayPriceItem?.barDisplayPriceAmountWithoutDiscount,
  );
  const isTax = /(?:^|_)TAX(?:ES)?(?:_|$)/i.test(type);
  const dueAtProperty = type.startsWith("PASS_THROUGH_");

  const rawExplanations = new Set<string>();
  if (typeof item.localizedExplanation === "string" && item.localizedExplanation.trim()) {
    rawExplanations.add(item.localizedExplanation.trim());
  }
  for (const nested of (item.nestedPriceItems ?? []) as RecordValue[]) {
    if (typeof nested?.localizedExplanation === "string" && nested.localizedExplanation.trim()) {
      rawExplanations.add(nested.localizedExplanation.trim());
    }
  }

  const taxDetails: CheckoutTaxDetail[] = [];
  const notes: string[] = [];
  for (const block of rawExplanations) {
    for (const rawLine of block.split(/\r?\n/)) {
      const line = normalizeSpaces(rawLine);
      if (!line || GENERIC_TAX_BLURB.test(line)) continue;
      const taxMatch = line.match(/^([+\-\u2212]?\$[\d,]+(?:\.\d+)?(?:\s*USD)?)\s+(.+)$/i);
      const parsedAmount = taxMatch ? parseUsd(taxMatch[1]) : undefined;
      if (isTax && taxMatch && parsedAmount !== undefined) {
        taxDetails.push({ label: taxMatch[2], amount: parsedAmount });
      } else if (!notes.includes(line)) {
        notes.push(line);
      }
    }
  }

  return {
    type,
    title,
    amount,
    ...(originalAmount !== undefined ? { originalAmount } : {}),
    isTax,
    dueAtProperty,
    ...(taxDetails.length ? { taxDetails } : {}),
    ...(notes.length ? { notes } : {}),
  };
}

function formatQuoteMarkdown(quote: StayQuote): string {
  const { pricing } = quote;
  const taxSummary = pricing.taxesAddedAtCheckout
    ? `includes ${usd(pricing.taxes)} taxes; ${usd(pricing.beforeTaxes)} before taxes`
    : "$0 added taxes at checkout";
  const dueSummary =
    pricing.dueAtProperty > 0
      ? `${usd(pricing.dueNow)} due at booking · ${usd(pricing.dueAtProperty)} due at property`
      : pricing.paymentSchedule.length > 1
        ? pricing.paymentSchedule.map((entry) => `${entry.title}: ${usd(entry.amount)}`).join(" · ")
        : undefined;

  const metaFields = [
    field("Dates", `${quote.checkin} → ${quote.checkout} (${countLabel(quote.nights, "night")})`),
    field("Guests", quote.guests),
    field("Rating", [quote.rating, quote.badge].filter(Boolean).join(" · ")),
    field("Total", `${usd(pricing.total)} ${pricing.currency} (${taxSummary})`),
    field("Payment", dueSummary),
    `- **Book page:** [Open checkout](${quote.bookUrl})`,
  ].filter(Boolean);

  const lines = [
    `# [${md(quote.name)}](${quote.url})`,
    "",
    ...metaFields,
    "",
    "## Price breakdown",
    "",
    ...pricing.items.flatMap((item) => {
      const extras = [
        item.originalAmount !== undefined ? `was ${usd(item.originalAmount)}` : "",
        item.dueAtProperty ? "due at property" : "",
      ]
        .filter(Boolean)
        .join("; ");
      const head = `- ${md(item.title)}: ${usd(item.amount)}${extras ? ` (${md(extras)})` : ""}`;
      const sub = [
        ...(item.taxDetails ?? []).map((tax) => `  - ${md(tax.label)}: ${usd(tax.amount)}`),
        ...(item.notes ?? []).map((note) => `  - ${md(note)}`),
      ];
      return [head, ...sub];
    }),
    `- **Total:** ${usd(pricing.total)}`,
  ];

  if (pricing.informationalItems?.length) {
    lines.push(
      "",
      "## Additional fees",
      "",
      ...pricing.informationalItems.map((item) => `- ${md(item.title)}: ${usd(item.amount)}`),
    );
  }
  if (pricing.warning) lines.push("", `> ${md(pricing.warning)}`);

  if (quote.cancellation?.options?.length) {
    lines.push(
      "",
      "## Cancellation options",
      "",
      ...quote.cancellation.options.map(
        (option) =>
          `- **${md(option.title)}${option.selected ? " (selected)" : ""}**${option.description ? ` — ${md(option.description)}` : ""}`,
      ),
    );
  } else if (quote.cancellation?.title || quote.cancellation?.subtitle) {
    lines.push(
      "",
      "## Cancellation",
      "",
      `- ${md([quote.cancellation.title, quote.cancellation.subtitle].filter(Boolean).join(" — "))}`,
    );
  }

  return lines.join("\n");
}

function normalizeSpaces(value: string): string {
  return value
    .replace(/[\u00a0\u2009\u202f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseMicros(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function parseCheckoutAmount(amount: RecordValue | undefined): number | undefined {
  const micros = parseMicros(amount?.amountMicros);
  if (micros !== undefined) return round2(micros / 1_000_000);
  return parseUsd(amount?.amountFormatted);
}

function parseUsd(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = normalizeSpaces(value);
  const match = cleaned.match(/^([+\-\u2212]?)\s*\$\s*([\d,]+(?:\.\d+)?)(?:\s*USD)?$/i);
  if (!match) return undefined;
  const amount = Number(match[2].replaceAll(",", ""));
  if (!Number.isFinite(amount)) return undefined;
  return match[1] === "-" || match[1] === "\u2212" ? -amount : amount;
}

const USD_FORMAT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

function usd(value: number): string {
  return USD_FORMAT.format(value);
}

async function createClient(refresh: boolean): Promise<AirbnbClient> {
  const { default: env } = await import("./src/env");
  let cookie = env.AIRBNB_SESSION_COOKIE;
  let apiKey = env.AIRBNB_API_KEY;
  if (refresh) {
    const invoke = path.join(homedir(), "code/chrome-browsergate/scripts/invoke");
    if (!existsSync(invoke)) throw new Error(`Browser Gate is missing at ${invoke}.`);
    const result = spawnSync(invoke, ["get-session", `${ORIGIN}/trips`, "--json"], {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    if (result.error || result.status !== 0)
      throw new Error(
        "Could not read the Airbnb session. Open Chrome with Browser Gate enabled and sign in to airbnb.com.",
      );
    const session = JSON.parse(result.stdout);
    if (session.strategy !== "airbnb" || session.tokenType !== "cookie" || !session.token)
      throw new Error("Rebuild and reload Browser Gate with its Airbnb session strategy.");
    cookie = session.token;
    const response = await fetch(`${ORIGIN}/trips`, {
      headers: { cookie: cookie! },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error(
        "Open Airbnb in Chrome and complete sign-in or verification before refreshing.",
      );
    const html = await response.text();
    const instances = scriptJson(html, "data-injector-instances");
    if (
      !instances.root?.find(
        ([name, value]: [string, RecordValue]) => name === "UserDataToken" && value?.id,
      )
    )
      throw new Error("Sign in to Airbnb in Chrome, then retry.");
    apiKey = scriptJson(html, "data-initializer-bootstrap")["layout-init"]?.api_config?.key;
    if (!apiKey) throw new Error("Airbnb page data changed: missing API configuration.");
    const client = new AirbnbClient(cookie!, apiKey);
    await client.query("TripListQuery", {});
    const file = path.join(import.meta.dir, ".env.local");
    let content = existsSync(file) ? readFileSync(file, "utf8") : "";
    for (const [key, value] of Object.entries({
      AIRBNB_SESSION_COOKIE: cookie!,
      AIRBNB_API_KEY: apiKey,
    })) {
      const line = `${key}=${JSON.stringify(value)}`;
      const pattern = new RegExp(`^${key}=.*$`, "m");
      content = pattern.test(content)
        ? content.replace(pattern, () => line)
        : `${content.trimEnd()}\n${line}\n`;
    }
    writeFileSync(file, content, { mode: 0o600 });
    console.error(
      "Refreshed Airbnb credentials in .env.local. Normal commands use the API directly.",
    );
    return client;
  }
  if (!cookie || !apiKey)
    throw new Error(
      "Run airbnb reservations --refresh-session once to save credentials from your signed-in Chrome session.",
    );
  return new AirbnbClient(cookie, apiKey);
}

class AirbnbClient {
  constructor(
    private readonly cookie: string,
    private readonly apiKey: string,
  ) {}

  private async request(url: URL, headers: Record<string, string> = {}): Promise<Response> {
    if (url.origin !== ORIGIN) throw new Error("Airbnb requests must stay on www.airbnb.com.");
    const response = await fetch(url, {
      headers: { cookie: this.cookie, ...headers },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (
      response.status === 401 ||
      response.status === 403 ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new Error(
        "Airbnb requires sign-in or browser verification. Open airbnb.com in Chrome, complete it, then rerun with --refresh-session.",
      );
    }
    if (!response.ok) throw new Error(`Airbnb returned HTTP ${response.status}. Try again later.`);
    return response;
  }

  async query(name: keyof typeof QUERIES, variables: RecordValue): Promise<RecordValue> {
    const hash = QUERIES[name];
    const url = new URL(`/api/v3/${name}/${hash}`, ORIGIN);
    url.search = new URLSearchParams({
      operationName: name,
      locale: "en",
      currency: "USD",
      variables: JSON.stringify(variables),
      extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: hash } }),
    }).toString();
    const response = await this.request(url, {
      "x-airbnb-api-key": this.apiKey,
      "x-airbnb-supports-airlock-v2": "true",
    });
    let result: RecordValue;
    try {
      result = await response.json();
    } catch {
      throw new Error("Airbnb returned non-JSON data. Check the site in Chrome and retry.");
    }
    if (result.errors?.length || !result.data) {
      throw new Error(
        `Airbnb could not run ${name}. Check access in Chrome; its private query definition may have changed.`,
      );
    }
    return result.data;
  }
}

async function reservations(client: AirbnbClient, code?: string): Promise<string> {
  let trips: RecordValue[];
  if (code) {
    const matches = (
      await client.query("ReservationTripIdQuery", {
        confirmationCode: code,
        isStay: true,
        isActivity: false,
      })
    ).stayReservations;
    const trip = matches?.[0]?.trip;
    if (!trip?.id) throw new Error("Reservation not found or unavailable to this account.");
    trips = [trip];
  } else {
    let connection = (await client.query("TripListQuery", {})).viewer?.trips;
    trips = nodes(connection);
    const cursors = new Set<string>();
    while (connection.pageInfo?.hasNextPage) {
      const after = connection.pageInfo.endCursor;
      if (!after || cursors.has(after))
        throw new Error("Airbnb trip pagination stopped advancing.");
      cursors.add(after);
      const data = await client.query("TripListQuery", { after });
      connection = data.viewer?.trips;
      trips.push(...nodes(connection));
    }
  }
  const sections: string[] = [];
  for (const trip of trips) {
    const id = rawId(trip.id);
    const details = (await client.query("TripDetailsQuery", { tripId: trip.id })).node;
    if (!details) throw new Error(`Trip ${id} is unavailable.`);
    for (const item of nodes(details.scheduledItems)) {
      const stay = item.details?.stayReservation;
      if (!stay || (code && stay.confirmationCode !== code)) continue;
      const listing = stay.supplyListing;
      const rooms = listing?.roomsAndSpaces;
      const rating = listing?.demandListing?.listingRatingStats?.overallRatingStats;
      sections.push(
        [
          `## ${md(details.displayName)} — ${md(stay.confirmationCode)}`,
          "",
          field("Status", stay.guestFacingStatus ?? details.status),
          field("Check-in", localTime(item.start?.dateTime)),
          field("Check-out", localTime(item.end?.dateTime)),
          field("Address", item.guestFacingLocation?.oneLineAddress),
          field("Host", listing?.primaryHostUser?.displayFirstName),
          field("Guests", guests(stay.guestCountDetails)),
          field(
            "Travelers",
            nodes(details.travelers)
              .map((t) => t.user?.displayFirstName)
              .filter(Boolean)
              .join(", "),
          ),
          rooms
            ? field(
                "Rooms",
                [
                  countLabel(rooms.numberOfBedrooms, "bedroom"),
                  countLabel(rooms.numberOfBeds, "bed"),
                  countLabel(rooms.numberOfBathrooms, "bathroom"),
                ]
                  .filter(Boolean)
                  .join(", "),
              )
            : "",
          rating
            ? field("Rating", `${rating.ratingAverage}/5 (${rating.ratingCount} reviews)`)
            : "",
          listing?.id ? `- [Listing](${ORIGIN}/rooms/${rawId(listing.id)})` : "",
          `- [Trip details](${ORIGIN}/trips/v1/${id})`,
        ]
          .filter((line) => line !== "")
          .join("\n")
          .replace(/\n-/, "\n\n-"),
      );
    }
  }
  if (code && sections.length === 0)
    throw new Error("No stay details were returned for that confirmation code.");
  return [
    `# Airbnb reservations${code ? "" : " — current and upcoming"}`,
    ...(sections.length ? sections : ["No stay reservations found."]),
  ].join("\n\n");
}

async function wishlists(client: AirbnbClient, id?: string): Promise<string> {
  if (id) {
    const data = await client.query("WishlistDetailPageDataQuery", {
      wishlistID: btoa(`Wishlist:${id}`),
    });
    if (!data.node) throw new Error("Wishlist not found or unavailable to this account.");
    return wishlistDetails(data.node, id);
  }
  let lists = (
    await client.query("WishlistIndexPageQuery", {
      limit: 12,
      offset: 0,
      treatmentFlags: ["wishlist_should_load_service"],
    })
  ).presentation?.wishlistIndexPage?.wishlists;
  if (!Array.isArray(lists)) throw new Error("Airbnb wishlist response changed.");
  const all = new Map<string, RecordValue>();
  let offset = 0;
  while (true) {
    const previousSize = all.size;
    for (const list of lists) all.set(list.id, list);
    if (lists.length < 12) break;
    if (all.size === previousSize) throw new Error("Airbnb wishlist pagination stopped advancing.");
    offset += lists.length;
    const data = await client.query("WishlistIndexPageQuery", {
      limit: 12,
      offset,
      treatmentFlags: ["wishlist_should_load_service"],
    });
    lists = data.presentation?.wishlistIndexPage?.wishlists;
    if (!Array.isArray(lists)) throw new Error("Airbnb wishlist response changed.");
  }
  return [
    "# Airbnb wishlists",
    ...Array.from(all.values(), (list) => {
      const products = Object.entries(list.productIds ?? {}).filter(
        ([key, value]) => key !== "__typename" && Array.isArray(value),
      );
      return [
        `## [${md(list.name)}](${ORIGIN}/wishlists/${rawId(list.id)})`,
        "",
        field("ID", rawId(list.id)),
        field("Owner", list.wishlistUser?.contextualUser?.displayFirstName),
        field("Privacy", list.isPrivate ? "Private" : "Public"),
        field(
          "Collaborators",
          (list.collaboratorUsers ?? [])
            .map((u: RecordValue) => u.contextualUser?.displayFirstName)
            .filter(Boolean)
            .join(", "),
        ),
        field("Dates", dateRange(list.dateRangeDetails)),
        field("Guests", guests(list.guestDetails)),
        field(
          "Saved items",
          products
            .filter(([, value]) => (value as unknown[]).length > 0)
            .map(([key, value]) =>
              countLabel(
                (value as unknown[]).length,
                (
                  {
                    stayIds: "stay",
                    experienceIds: "experience",
                    placeIds: "place",
                    airbnbCanonicalPlaceIds: "place",
                  } as Record<string, string>
                )[key] ?? key.replace(/Ids$/, ""),
              ),
            )
            .join(", ") || "0",
        ),
      ]
        .filter(Boolean)
        .join("\n")
        .replace(/\n-/, "\n\n-");
    }),
    ...(all.size ? [] : ["No wishlists found."]),
  ].join("\n\n");
}

function wishlistDetails(list: RecordValue, id: string): string {
  const items = nodes(list.wishlistItems);
  const sections = [
    `# ${md(list.name)}`,
    `[Open wishlist](${ORIGIN}/wishlists/${id})`,
    [
      field("Owner", list.wishlistUser?.contextualUser?.displayFirstName),
      field("Dates", dateRange(list.dateRangeDetails)),
      field("Guests", guests(list.guestDetails)),
      field("Saved items", items.length),
    ]
      .filter(Boolean)
      .join("\n"),
  ];
  for (const item of items) {
    const card = item.dumbledoreListing;
    const listing = card?.listing;
    const price = card?.pricingQuote?.structuredStayDisplayPrice;
    const activity = item.listing;
    const activityRating = activity?.listingRatingStats?.overallRatingStats;
    const title =
      activity?.descriptions?.name?.localizedValue?.localizedStringWithTranslationPreference ??
      listing?.subtitle ??
      listing?.title ??
      item.title ??
      `${item.__typename?.replace(/WishlistItem$/, "") ?? "Saved item"} ${item.entityId}`;
    const url =
      item.__typename === "StayWishlistItem"
        ? `${ORIGIN}/rooms/${encodeURIComponent(item.entityId)}`
        : item.__typename === "ExperienceWishlistItem"
          ? `${ORIGIN}/experiences/${encodeURIComponent(item.entityId)}`
          : undefined;
    const summary = [
      `## ${url ? `[${md(title)}](${url})` : md(title)}`,
      "",
      field("Location", listing?.title),
      field(
        "Description",
        activity?.descriptions?.byline?.localizedValue?.localizedStringWithTranslationPreference,
      ),
      field(
        "Rating",
        listing?.avgRatingA11yLabel ??
          (activityRating
            ? `${activityRating.ratingAverage}/5 (${activityRating.ratingCount} reviews)`
            : undefined),
      ),
      field(
        "Price",
        price?.primaryLine?.accessibilityLabel ??
          item.displayPrice?.primaryLine?.accessibilityLabel,
      ),
      field(
        "Availability",
        typeof item.isAvailable === "boolean"
          ? item.isAvailable
            ? "Available for saved search"
            : "Unavailable for saved search"
          : undefined,
      ),
      field(
        "Details",
        listing?.structuredContent?.primaryLine
          ?.map((line: RecordValue) => line.body)
          .filter(Boolean)
          .join(", "),
      ),
      field(
        "Votes",
        item.votes
          ?.map(
            (vote: RecordValue) =>
              `${vote.user?.contextualUser?.displayFirstName ?? "Guest"}: ${vote.vote}`,
          )
          .join(", "),
      ),
    ]
      .filter(Boolean)
      .join("\n")
      .replace(/\n-/, "\n\n-");
    const notes = (item.notes ?? []).map(
      (note: RecordValue) =>
        `**${md(note.user?.contextualUser?.displayFirstName ?? "Note")}**\n\n${String(
          note.noteContent ?? "",
        )
          .split("\n")
          .map((line) => `> ${md(line)}`)
          .join("\n")}`,
    );
    sections.push([summary, ...notes].join("\n\n"));
  }
  if (!items.length) sections.push("No saved items.");
  return sections.join("\n\n");
}

function scriptJson(html: string, id: string): RecordValue {
  const text = html.match(
    new RegExp(`<script\\b[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)<\\/script>`),
  )?.[1];
  if (!text)
    throw new Error(
      "Airbnb page data is unavailable. Open Airbnb in Chrome and check for sign-in or verification.",
    );
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Airbnb returned invalid ${id} data.`);
  }
}

function nodes(connection: RecordValue | undefined): RecordValue[] {
  if (!Array.isArray(connection?.edges)) throw new Error("Airbnb response changed: missing items.");
  return connection.edges.map((edge: RecordValue) => edge.node).filter(Boolean);
}

function rawId(id: string): string {
  const decoded = Buffer.from(id, "base64").toString("utf8").split(":").at(-1);
  if (!decoded || !/^\d+$/.test(decoded)) throw new Error("Airbnb returned an invalid ID.");
  return decoded;
}

function md(value: unknown): string {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\`*_{}[\]<>|#]/g, "\\$&");
}

function field(label: string, value: unknown): string {
  return value === undefined || value === null || value === ""
    ? ""
    : `- **${label}:** ${md(value)}`;
}

function localTime(value?: RecordValue): string | undefined {
  if (!value?.dateTime) return undefined;
  return `${new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: value.listingTimeZone }).format(new Date(value.dateTime))} (${value.listingTimeZone})`;
}

function dateRange(value?: RecordValue): string | undefined {
  return value?.checkIn ? `${value.checkIn} → ${value.checkOut ?? "unspecified"}` : undefined;
}

function guests(value?: RecordValue): string | undefined {
  if (!value) return undefined;
  return Object.entries({
    adults: value.numberOfAdults,
    children: value.numberOfChildren,
    infants: value.numberOfInfants,
    pets: value.numberOfPets,
  })
    .filter(([, count]) => typeof count === "number" && count > 0)
    .map(([label, count]) =>
      countLabel(
        count,
        (
          { adults: "adult", children: "child", infants: "infant", pets: "pet" } as Record<
            string,
            string
          >
        )[label],
      ),
    )
    .join(", ");
}

function countLabel(count: unknown, label: string): string {
  if (typeof count !== "number") return "";
  return `${count} ${count === 1 ? label : label === "child" ? "children" : `${label}s`}`;
}

import { config } from './config.js';

/**
 * Google's list prices, USD per 1M tokens on the global endpoint. Thinking is
 * billed as output. Checked 2026-12-01 against
 * https://cloud.google.com/model-garden/pricing
 *
 * These are estimates of the bill, not the bill: discounts, credits and tax are
 * not known here.
 */
interface ListPrice {
  text: number;
  audio: number;
  output: number;
}

const flat = (input: number, output: number): ListPrice => ({ text: input, audio: input, output });

/** 3.8 Flash and 3.6 Flash double in price on this date. */
const FLASH_PRICE_RISE = Date.UTC(2027, 0, 1);
const flash = (at: number): ListPrice => (at < FLASH_PRICE_RISE ? flat(0.75, 3.75) : flat(1.5, 7.5));

const PRICES = new Map<string, (at: number) => ListPrice>([
  ['gemini-3.5-flash-lite', () => flat(0.3, 2.5)],
  ['gemini-3.1-flash-lite', () => ({ text: 0.25, audio: 0.5, output: 1.5 })],
  ['gemini-3.8-flash', flash],
  ['gemini-3.6-flash', flash],
  ['gemini-4-hydrogen', () => flat(1.5, 7.5)],
]);

/**
 * A model missing from the table is charged at the dearest Gemini 4 price
 * found. Guessing low would let a typo in a MODEL_* variable spend past the
 * limits.
 */
const UNKNOWN = flat(4, 20);

/** Every endpoint except global costs a tenth more. */
const REGIONAL_MULTIPLIER = 1.1;

export interface ModelPrice extends ListPrice {
  /** The model is not in the table, so this is a guess on the high side. */
  priceAssumed: boolean;
}

export function priceFor(model: string, at: number): ModelPrice {
  const known = PRICES.get(model);
  return { ...(known ? known(at) : UNKNOWN), priceAssumed: !known };
}

export interface TokenCounts {
  text: number;
  audio: number;
  /** Visible output and thinking together. */
  output: number;
}

/**
 * Money is counted in whole billionths of a dollar. Every rate in the table is a
 * whole number of them per token, so sums are exact and a limit is never missed
 * by a rounding error.
 */
export const NANO_PER_USD = 1_000_000_000;

export const toUsd = (nano: number): number => nano / NANO_PER_USD;

export function costNano(
  model: string,
  tokens: TokenCounts,
  at: number,
): { nano: number; priceAssumed: boolean } {
  const price = priceFor(model, at);
  const multiplier = config.location === 'global' ? 1 : REGIONAL_MULTIPLIER;
  // 1 USD per 1M tokens is 1,000 nano-dollars per token.
  const rate = (usdPerMillion: number) => Math.round(usdPerMillion * 1_000 * multiplier);
  return {
    nano:
      Math.ceil(tokens.text) * rate(price.text) +
      Math.ceil(tokens.audio) * rate(price.audio) +
      Math.ceil(tokens.output) * rate(price.output),
    priceAssumed: price.priceAssumed,
  };
}

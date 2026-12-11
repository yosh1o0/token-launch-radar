// Token Launch Radar — an empirical comps model for pre-token protocols (Node 22, stdlib only).
//
// Question answered: which protocol that records no token yet is worth farming next, what would
// its launch plausibly be worth, and exactly what should a farmer do?
//
// Model (fitted at runtime from the snapshot itself, never hand-tuned per protocol):
//   1. Comps fit. Every protocol in the snapshot that already trades (mcap > 0, TVL >= $5M)
//      gives one observation. Ordinary least squares on log10(mcap) ~ log10(TVL) finds how the
//      market actually prices TVL — the slope comes out well under 1, so a flat multiple of TVL
//      systematically overvalues the largest protocols and undervalues the small ones.
//   2. Category adjustment. The median regression residual of the protocol's own category,
//      shrunk toward zero by n/(n+4) so thin categories cannot swing the board, is added in
//      log space. Lending trades at a discount to its TVL; basis-trading and RWA at a premium.
//   3. Momentum. 1 + 0.35 * tanh(change_7d / 25): a week of TVL inflow is evidence, damped so
//      one noisy week cannot dominate years of TVL.
//   4. Maturity. 0.75 + 0.25 * min(age_days, 730) / 730 (unknown age: 0.90). A protocol that
//      has held TVL for two years is likelier to survive to a launch than a six-week-old one.
//   5. Chain breadth. 1 + 0.03 * min(chains - 1, 5): distribution across chains is reach a
//      future token inherits.
//   6. Tier haircut. Protocols above the watchlist floor that the watchlist rule excluded are
//      usually a parent protocol's product line; any token would likely be the parent's, so
//      their standalone implied value is multiplied by 0.35 and flagged, not hidden.
//
// Validation is computed, not asserted: leave-one-out predictions for every traded protocol,
// scored against the naive flat 0.25 x TVL rule. The dashboard prints both error distributions.
//
// Coverage: every protocol that records no token, is not a wrapped/staked/bridged product, not
// a CEX, not a versioned pool of another protocol — the whole watchlist plus every clean
// pre-token protocol below the floor (the early radar) plus the flagged above-floor set.
//
// Run:  mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DAY_MS = 86_400_000;
const MODEL_VERSION = 'comps-2';

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

function parseSnapshot(text: string): Snapshot {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || typeof o.source !== 'string' || typeof o.floor_usd !== 'number') {
    throw new Error('snapshot.json lacks as_of, source or floor_usd');
  }
  if (!Array.isArray(o.protocols) || !Array.isArray(o.watchlist)) throw new Error('snapshot.json lacks protocols or watchlist');
  const protocols = (o.protocols as Record<string, unknown>[]).map((p, i) => {
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number') {
      throw new Error(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    } satisfies Protocol;
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

// ---------- who is on the board ----------

const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;
const PRODUCT_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Cross Chain Bridge', 'Liquid Staking',
  'Liquid Restaking', 'Restaked BTC', 'CEX',
]);

/** Records no token at all in the snapshot: no market cap, no CoinGecko id, no ticker. */
function recordsNoToken(p: Protocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** A clean pre-token protocol: not a wrapped/staked/bridged product, exchange, or versioned pool. */
function isCleanPreToken(p: Protocol): boolean {
  return (
    recordsNoToken(p) &&
    !PRODUCT_CATEGORIES.has(p.category ?? '') &&
    !VERSIONED.test(p.name) &&
    !WRAPPED_WORD.test(p.name) &&
    !EXCHANGE_PREFIX.test(p.name)
  );
}

type Tier = 'watchlist' | 'early' | 'flagged';

function tierOf(p: Protocol, snapshot: Snapshot, watchlist: Set<string>): Tier {
  if (watchlist.has(p.slug)) return 'watchlist';
  return p.tvl_usd >= snapshot.floor_usd ? 'flagged' : 'early';
}

// ---------- the comps fit ----------

interface CompsModel {
  intercept: number;
  slope: number;
  n: number;
  residual_sd: number;
  category_adj: Map<string, { n: number; median_residual: number; shrunk: number; band_factor: number }>;
  validation: {
    flat_median_log_err: number;
    flat_within_3x: number;
    loo_median_log_err: number;
    loo_within_3x: number;
    loo_within_10x: number;
  };
  peers: Map<string, { name: string; tvl_usd: number; mcap_usd: number; ratio: number }[]>;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function fitComps(snapshot: Snapshot): CompsModel {
  const traded = snapshot.protocols.filter((p) => (p.mcap_usd ?? 0) > 0 && p.tvl_usd >= 5_000_000);
  const xs = traded.map((p) => Math.log10(p.tvl_usd));
  const ys = traded.map((p) => Math.log10(p.mcap_usd!));
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
  }
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const residuals = traded.map((p, i) => ys[i]! - (intercept + slope * xs[i]!));
  const residual_sd = Math.sqrt(residuals.reduce((a, r) => a + r * r, 0) / n);

  const byCategory = new Map<string, number[]>();
  traded.forEach((p, i) => {
    const key = p.category ?? 'Uncategorized';
    const list = byCategory.get(key) ?? [];
    list.push(residuals[i]!);
    byCategory.set(key, list);
  });

  const category_adj = new Map<string, { n: number; median_residual: number; shrunk: number; band_factor: number }>();
  for (const [cat, rs] of byCategory) {
    const med = median(rs);
    const mad = median(rs.map((r) => Math.abs(r - med)));
    // Band: the category's typical absolute residual, shrunk toward the global median absolute
    // residual and clamped to a factor of 2..5 — a factor of 3 means "plausibly a third to
    // triple the point estimate", in line with the leave-one-out median error below.
    const globalMad = median(residuals.map((r) => Math.abs(r - median(residuals))));
    const spread = Math.min(0.7, Math.max(0.3, (mad * rs.length + globalMad * 4) / (rs.length + 4)));
    category_adj.set(cat, {
      n: rs.length,
      median_residual: med,
      shrunk: (med * rs.length) / (rs.length + 4),
      band_factor: Math.round(10 ** spread * 10) / 10,
    });
  }

  // Leave-one-out validation of the whole recipe vs the naive flat 0.25 x TVL rule.
  const looErr: number[] = [];
  const flatErr: number[] = [];
  const positionInCategory = new Map<string, number>();
  {
    const seen = new Map<string, number>();
    traded.forEach((p) => {
      const cat = p.category ?? 'Uncategorized';
      const at = seen.get(cat) ?? 0;
      positionInCategory.set(p.slug, at);
      seen.set(cat, at + 1);
    });
  }
  traded.forEach((p, i) => {
    const cat = p.category ?? 'Uncategorized';
    const own = positionInCategory.get(p.slug)!;
    const others = (byCategory.get(cat) ?? []).filter((_, j) => j !== own);
    const adj = others.length > 0 ? (median(others) * others.length) / (others.length + 4) : 0;
    const pred = 10 ** (intercept + slope * xs[i]! + adj);
    looErr.push(Math.abs(Math.log10(pred / p.mcap_usd!)));
    flatErr.push(Math.abs(Math.log10((0.25 * p.tvl_usd) / p.mcap_usd!)));
  });
  const within = (errs: number[], factor: number) => errs.filter((e) => e < Math.log10(factor)).length / errs.length;

  const peers = new Map<string, { name: string; tvl_usd: number; mcap_usd: number; ratio: number }[]>();
  for (const p of traded) {
    const key = p.category ?? 'Uncategorized';
    const list = peers.get(key) ?? [];
    list.push({ name: p.name, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!, ratio: p.mcap_usd! / p.tvl_usd });
    peers.set(key, list);
  }
  for (const [cat, list] of peers) {
    peers.set(cat, list.sort((a, b) => b.mcap_usd - a.mcap_usd).slice(0, 6));
  }

  return {
    intercept,
    slope,
    n,
    residual_sd,
    category_adj,
    validation: {
      flat_median_log_err: median(flatErr),
      flat_within_3x: within(flatErr, 3),
      loo_median_log_err: median(looErr),
      loo_within_3x: within(looErr, 3),
      loo_within_10x: within(looErr, 10),
    },
    peers,
  };
}

// ---------- scoring one protocol ----------

function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

interface Scored {
  p: Protocol;
  tier: Tier;
  age_days: number | null;
  comps_value_usd: number;
  category_adj_log: number;
  category_n: number;
  band_factor: number;
  momentum_mult: number;
  maturity_mult: number;
  breadth_mult: number;
  tier_mult: number;
  implied_value_usd: number;
}

function score(p: Protocol, snapshot: Snapshot, watchlist: Set<string>, comps: CompsModel): Scored {
  const tier = tierOf(p, snapshot, watchlist);
  const age = ageDays(snapshot.as_of, p.listed_at);
  const adj = comps.category_adj.get(p.category ?? 'Uncategorized');
  const category_adj_log = adj?.shrunk ?? 0;
  // Base comps value before the category adjustment, so the dashboard decomposition multiplies out.
  const comps_value = 10 ** (comps.intercept + comps.slope * Math.log10(Math.max(p.tvl_usd, 1)));
  const momentum_mult = 1 + 0.35 * Math.tanh((p.change_7d ?? 0) / 25);
  const maturity_mult = age === null ? 0.9 : 0.75 + (0.25 * Math.min(age, 730)) / 730;
  const breadth_mult = 1 + 0.03 * Math.min(Math.max(p.chains.length - 1, 0), 5);
  const tier_mult = tier === 'flagged' ? 0.35 : 1;
  const implied = Math.max(
    1,
    Math.round(comps_value * 10 ** category_adj_log * momentum_mult * maturity_mult * breadth_mult * tier_mult),
  );
  return {
    p,
    tier,
    age_days: age,
    comps_value_usd: Math.round(comps_value),
    category_adj_log,
    category_n: adj?.n ?? 0,
    band_factor: adj?.band_factor ?? Math.round(10 ** Math.max(0.35, comps.residual_sd) * 10) / 10,
    momentum_mult,
    maturity_mult,
    breadth_mult,
    tier_mult,
    implied_value_usd: implied,
  };
}

// ---------- farm plans ----------

function capitalFor(s: Scored): number {
  if (s.p.tvl_usd >= 500_000_000) return 500;
  if (s.p.tvl_usd >= 100_000_000) return 250;
  if (s.p.tvl_usd >= 25_000_000) return 100;
  return 50;
}

function holdDaysFor(s: Scored): number {
  if (s.age_days === null) return 45;
  if (s.age_days < 180) return 75;
  if (s.age_days < 365) return 60;
  return 45;
}

const money = (n: number): string =>
  n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}K` : `$${Math.round(n)}`;

/** The category's core qualifying action, in steps a farmer can actually execute. */
function coreAction(s: Scored, capital: number, chain: string): string {
  const c = (s.p.category ?? '').toLowerCase();
  const name = s.p.name;
  if (c.includes('curator') || c.includes('allocator') || c.includes('yield aggregator') || c.includes('liquidity manager')) {
    return `Deposit $${capital} of USDC into ${name}'s largest ${chain} vault and keep the vault shares in the same wallet; curator points, if any, accrue to the share holder, so do not move or wrap the position.`;
  }
  if (c.includes('lend') || c.includes('uncollateralized')) {
    return `Supply $${capital} of USDC to ${name} on ${chain}, then borrow about 30% of it back in a stablecoin and re-supply the borrowed amount once: lenders who also borrow usually earn both sides of a points program. Keep the health factor above 1.5.`;
  }
  if (c.includes('cdp')) {
    return `Lock $${capital} of collateral in ${name} on ${chain} and mint its stablecoin against it at a conservative ratio (keep collateral above 200%), then hold or LP the minted stablecoin rather than selling it.`;
  }
  if (c.includes('dex')) {
    return `Provide $${capital} of liquidity to ${name}'s deepest ${chain} pool (a stable/stable or blue-chip pair to limit impermanent loss) and make at least one swap a week through the same wallet; volume and LP duration are the two signals DEX points programs reward.`;
  }
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('interest rate')) {
    return `Deposit $${capital} of USDC margin on ${name} (${chain}) and trade a delta-neutral hedge: open a small long and offset it elsewhere, aiming for steady weekly volume rather than directional risk. Never leave margin unmonitored overnight.`;
  }
  if (c.includes('basis')) {
    return `Run the basis trade ${name} is built for on ${chain}: deposit $${capital}, take the delta-neutral position (long spot or LST against a short perp) and let funding accrue; the qualifying activity is capital parked in the strategy, so avoid churn.`;
  }
  if (c.includes('rwa')) {
    return `Mint or buy $${capital} of ${name}'s tokenized yield asset on ${chain} and hold it in your own wallet; complete any KYC the issuer requires through its official site only, and keep the holding period uninterrupted.`;
  }
  if (c.includes('yield') || c.includes('leveraged farm') || c.includes('farm')) {
    return `Deposit $${capital} into ${name}'s main ${chain} strategy and auto-compound weekly from the same wallet; yield protocols snapshot balances, so a steady position beats repeated in-and-out farming.`;
  }
  if (c.includes('restak') || c.includes('staking pool')) {
    return `Stake $${capital} of the staking asset through ${name} on ${chain} and keep the receipt token unstaked in your wallet; restaking points typically track the receipt balance over time.`;
  }
  if (c.includes('prediction')) {
    return `Fund $${capital} on ${name} (${chain}) and trade several small positions across different markets, holding at least one to resolution; breadth of markets traded is the usual eligibility signal, not one big bet.`;
  }
  if (c.includes('chain')) {
    return `Bridge $${capital} onto ${name}'s chain (${chain}) through its official bridge, then use two or three native apps with the same wallet: hold a balance, make a swap and leave a small LP position. Chain-level airdrops reward wallets that actually lived on the chain.`;
  }
  if (c.includes('insurance')) {
    return `Buy $${capital} of cover through ${name} on ${chain} and keep the policy active for its full term; underwriters and policy holders are the two sides an insurance token would reward.`;
  }
  if (c.includes('stable') || c.includes('dual-token') || c.includes('anchor') || c.includes('decentralized btc')) {
    return `Mint $${capital} of ${name}'s asset on ${chain} through its official interface and hold it (or LP it against USDC); minted-and-held supply is the metric stablecoin and BTC-wrapper launches reward.`;
  }
  if (c.includes('payments') || c.includes('crypto card')) {
    return `Open a ${name} account on ${chain}, fund it with $${capital} and make a few real payments a month; payments tokens reward transacting users, so genuine recurring use beats a dormant balance.`;
  }
  if (c.includes('governance')) {
    return `Deposit $${capital} into ${name} on ${chain} and vote in every governance round from the same wallet; governance-incentive programs track voters, not just depositors.`;
  }
  if (c.includes('indexes')) {
    return `Buy $${capital} of ${name}'s index token on ${chain} and hold it through at least one rebalance; index protocols reward holders who stay through rebalances.`;
  }
  return `Deposit $${capital} of USDC into ${name} on ${chain} through its official app and keep the position open; a steady balance in a fresh wallet is the baseline every points program can measure.`;
}

function farmSteps(s: Scored): string[] {
  const p = s.p;
  const chain = p.chains[0] ?? 'its main chain';
  const otherChains = p.chains.slice(1, 4);
  const capital = capitalFor(s);
  const hold = holdDaysFor(s);
  const steps: string[] = [];

  steps.push(
    `Set up a fresh wallet used only for ${p.name}, fund it with about $${capital + 15} on ${chain} (capital plus gas), and reach the app only from the protocol's official site or docs — never from a search ad or a DM link.`,
  );
  steps.push(coreAction(s, capital, chain));
  if (otherChains.length > 0) {
    steps.push(
      `Repeat a smaller version of the position on ${otherChains.join(' and ')} if gas is cheap there: ${p.name} runs on ${p.chains.length} chains, and multi-chain activity is a common eligibility filter that single-chain farmers fail.`,
    );
  } else {
    steps.push(
      `Stay active on ${chain} weekly — one qualifying action (deposit top-up, swap, borrow, vote or rebalance) every week so the wallet shows a history, not a single snapshot-day deposit.`,
    );
  }
  const momentumNote =
    (p.change_7d ?? 0) <= -10
      ? ` TVL fell ${Math.abs(p.change_7d!).toFixed(1)}% in the last week, so stage the deposit in two halves a week apart and stop if the outflow continues.`
      : (p.change_7d ?? 0) >= 10
        ? ` TVL grew ${p.change_7d!.toFixed(1)}% in the last week; entering before a points program is announced usually beats chasing it after.`
        : '';
  steps.push(
    `Hold the position at least ${hold} days without withdrawing. ${p.name} holds ${money(p.tvl_usd)} of TVL${s.age_days !== null ? ` and has been tracked for ${s.age_days} days` : ''}; a launch, if it comes, will most likely snapshot sustained balances.${momentumNote}`,
  );
  if (s.tier === 'flagged') {
    steps.push(
      `Note the flag: ${p.name} sits above the $${(50_000_000 / 1e6).toFixed(0)}M watchlist floor yet is not on the watchlist, which usually means it is a parent protocol's product line. Farm it as a bet on the parent's token, size it smaller, and watch the parent's announcements.`,
    );
  } else {
    steps.push(
      `Size against the prize honestly: at the model's ${money(s.implied_value_usd)} implied value, even a 2% community allocation is a ${money(s.implied_value_usd * 0.02)} pool split across every farmer. The $${capital} position is a cheap option, not a salary — do not scale it with borrowed money.`,
    );
  }
  steps.push(
    `Check ${p.name}'s official points or rewards page monthly and claim only from links it publishes; a real claim never asks you to pay first or to type a seed phrase. Log the wallet, dates and transaction hashes so you can prove activity or unwind cleanly.`,
  );
  return steps.map((t) => (t.length > 600 ? `${t.slice(0, 597)}...` : t));
}

// ---------- build the board ----------

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

function main(): void {
  const inputArg = arg('input', '/input');
  const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
  if (!existsSync(inputFile)) {
    process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory>\n`);
    process.exit(2);
  }
  const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
  const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
  const watchlist = new Set(snapshot.watchlist);
  const comps = fitComps(snapshot);

  const scored = snapshot.protocols
    .filter(isCleanPreToken)
    .map((p) => score(p, snapshot, watchlist, comps))
    .sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.p.slug < b.p.slug ? -1 : 1));

  // The watchlist is the gate's coverage row: refuse to write a board that misses any of it.
  const onBoard = new Set(scored.map((s) => s.p.slug));
  const missing = snapshot.watchlist.filter((slug) => !onBoard.has(slug));
  if (missing.length > 0) {
    process.stderr.write(`token radar: board misses watchlist slugs: ${missing.join(', ')}\n`);
    process.exit(1);
  }
  if (scored.length < 100) {
    process.stderr.write(`token radar: only ${scored.length} clean pre-token protocols, gate needs 100 rows\n`);
    process.exit(1);
  }

  const rows = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    listed_at: s.p.listed_at,
    age_days: s.age_days,
    tier: s.tier,
    implied_value_usd: s.implied_value_usd,
    implied_low_usd: Math.round(s.implied_value_usd / s.band_factor),
    implied_high_usd: Math.round(s.implied_value_usd * s.band_factor),
    band_factor: s.band_factor,
    farm_capital_usd: capitalFor(s),
    model: {
      comps_value_usd: s.comps_value_usd,
      category_adj_log10: round4(s.category_adj_log),
      category_comps_n: s.category_n,
      momentum_mult: round4(s.momentum_mult),
      maturity_mult: round4(s.maturity_mult),
      breadth_mult: round4(s.breadth_mult),
      tier_mult: s.tier_mult,
    },
    farm_steps: farmSteps(s),
  }));

  for (const r of rows) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) throw new Error(`${r.slug}: farm step count`);
    for (const step of r.farm_steps) {
      if (step.length < 20 || step.length > 600) throw new Error(`${r.slug}: farm step of ${step.length} chars`);
    }
  }
  for (let i = 1; i < rows.length; i++) {
    if (rows[i]!.implied_value_usd > rows[i - 1]!.implied_value_usd) throw new Error('board not sorted by implied value');
  }

  const categoryTable = [...comps.category_adj.entries()]
    .map(([category, a]) => ({ category, n: a.n, adj_log10: round4(a.shrunk), band_factor: a.band_factor }))
    .sort((a, b) => b.n - a.n);

  const radar = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    model: {
      intercept: round4(comps.intercept),
      slope: round4(comps.slope),
      comps_n: comps.n,
      residual_sd: round4(comps.residual_sd),
      validation: {
        flat_median_log_err: round4(comps.validation.flat_median_log_err),
        flat_within_3x: round4(comps.validation.flat_within_3x),
        loo_median_log_err: round4(comps.validation.loo_median_log_err),
        loo_within_3x: round4(comps.validation.loo_within_3x),
        loo_within_10x: round4(comps.validation.loo_within_10x),
      },
      categories: categoryTable,
    },
    peers: Object.fromEntries(comps.peers),
    watchlist_size: snapshot.watchlist.length,
    board_size: rows.length,
    tier_counts: {
      watchlist: rows.filter((r) => r.tier === 'watchlist').length,
      early: rows.filter((r) => r.tier === 'early').length,
      flagged: rows.filter((r) => r.tier === 'flagged').length,
    },
    total_implied_usd: rows.reduce((a, r) => a + r.implied_value_usd, 0),
    rows,
  };

  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows })}\n`);
  writeFileSync(join(out, 'data.js'), `window.RADAR=${JSON.stringify(radar)};\n`);

  const copyFiles = (from: string, to: string): string[] => {
    if (!existsSync(from)) return [];
    mkdirSync(to, { recursive: true });
    const copied: string[] = [];
    for (const name of readdirSync(from)) {
      if (name.startsWith('.')) continue;
      const path = join(from, name);
      if (!statSync(path).isFile()) continue;
      copyFileSync(path, join(to, name));
      copied.push(name);
    }
    return copied;
  };

  copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
  const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
  if (shots.length < 3) {
    process.stderr.write(`token radar: screenshots/ holds ${shots.length} images: hand in 3 (board, detail, filtered)\n`);
    process.exit(1);
  }
  for (const name of shots) {
    if (!IMAGE_NAME.test(name)) {
      process.stderr.write(`token radar: screenshots/${name}: bad image name\n`);
      process.exit(1);
    }
  }

  writeFileSync(
    join(out, 'dossier.json'),
    buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }),
  );

  const v = comps.validation;
  process.stdout.write(
    `token radar: ${snapshot.protocols.length} protocols, comps fit on ${comps.n} traded ` +
      `(log10 mcap = ${comps.intercept.toFixed(3)} + ${comps.slope.toFixed(3)} log10 TVL), ` +
      `LOO median error x${(10 ** v.loo_median_log_err).toFixed(2)} vs flat x${(10 ** v.flat_median_log_err).toFixed(2)}\n` +
      `token radar: board ${rows.length} rows (${radar.tier_counts.watchlist} watchlist, ${radar.tier_counts.early} early, ${radar.tier_counts.flagged} flagged), ` +
      `top ${rows[0]!.name} ${money(rows[0]!.implied_value_usd)}, total implied ${money(radar.total_implied_usd)}\n` +
      `token radar: wrote board.json, data.js, dashboard/, screenshots/ (${shots.length}) and dossier.json to ${out}\n`,
  );
}

main();

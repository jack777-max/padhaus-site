/* Padhaus — on-chain price history engine + chart renderers.
 *
 * No backend and no price API: a token's price series is reconstructed
 * in the browser by replaying the factory's own trade events against
 * the bonding-curve math in LaunchpadFactory.sol.
 *
 * Derivation (verified 2026-12-06 against the live BSC testnet
 * factory: replaying the full event history of both real tokens
 * reproduced getCurve() and spotPrice() exactly):
 *   - The curve starts at the factory's immutable virtualQuoteInit /
 *     virtualTokenInit. The launch (pre-trade) spot price is
 *     virtualQuoteInit / virtualTokenInit.
 *   - Buy(token, buyer, quoteInNet, fee, tokensOut):
 *       virtualQuote += quoteInNet;  virtualToken -= tokensOut.
 *     (The contract adds the net-of-fee input to the quote reserve.)
 *   - Sell(token, seller, tokensIn, quoteOutGross, fee, quoteOutNet):
 *       virtualQuote -= quoteOutGross;  virtualToken += tokensIn.
 *   - BuybackExecuted(token, nativeSpent, tokensBurned) — the
 *     pre-graduation buyback path moves the curve without emitting
 *     Buy, so it is replayed too:
 *       virtualQuote += nativeSpent;  virtualToken -= tokensBurned.
 *   - The spot price after each event is virtualQuote / virtualToken,
 *     the exact formula of the factory's spotPrice() view
 *     (virtualQuote * 1e18 / virtualToken, integer division).
 *   - Trade volume in native coin: Buy = quoteInNet + fee (the gross
 *     amount the buyer paid), Sell = quoteOutGross, Buyback =
 *     nativeSpent. This matches the homepage discovery scan.
 *
 * Post-graduation: once a token graduates, curve trading stops and
 * price discovery moves to its V3 pool (Uniswap V3, or PancakeSwap
 * V3 on BSC). The pool is initialized by the factory at the curve's
 * final spot price (_curveSqrtPriceX96 in LaunchpadFactory.sol), so
 * the pool period continues the series seamlessly. This engine
 * replays the pool's Swap events on top of the curve replay:
 *   - Pool discovery: the factory's graduatedPool(token) mapping,
 *     with a fallback to v3Factory.getPool(token, weth, 10000) using
 *     the factory's own v3Factory()/weth() getters (fee tier 10000 =
 *     the factory's POOL_FEE constant).
 *   - Price after each swap comes from the swap's sqrtPriceX96 (the
 *     pool state after the swap): with both assets at 18 decimals,
 *     price (native per token, x1e18) is sqrtP^2 * 1e18 / 2^192 when
 *     the token is token0, and 2^192 * 1e18 / sqrtP^2 when it is
 *     token1. Verified 2026-12-06: the conversion inverts the
 *     contract's _curveSqrtPriceX96 exactly (0 ppm at priceWei
 *     scale) in unit tests, and three live Base WETH/USDC pools
 *     (0.05% / 0.3% / 1% tiers) read through it agree on the ETH
 *     price within 0.6%.
 *   - Volume per swap is the absolute native-side amount, the same
 *     definition as the curve period, so volumes stay native-wei in
 *     the series and the USD display layer converts them as before.
 *   - A swap whose recipient is the launchpad factory itself is the
 *     post-graduation buyback path; it is labeled "buyback" like the
 *     curve-period buybacks.
 * If the pool cannot be resolved or its logs cannot be read, the
 * series falls back to the curve period alone and says so
 * (series.poolIncluded is false); pool data is never invented.
 *
 * Series are cached in localStorage keyed by chain + factory + token,
 * storing the curve state after the last scanned block, so repeat
 * visits only fetch the delta. Scans chunk eth_getLogs at 30,000
 * blocks (the Robinhood RPC cap) and halve the chunk on range errors.
 */

const CHART_SCAN_CHUNK = 30000;
const CHART_MAX_BACKWARD_CHUNKS = 90;
const SERIES_CACHE_PREFIX = "padhaus.series.v2.";
/* Some public RPCs refuse eth_getLogs entirely (the BSC testnet
 * dataseed answers "limit exceeded" for every range); a chain may
 * list fallback log endpoints here. */
const CHART_FALLBACK_RPCS = {
  97: ["https://bsc-testnet-rpc.publicnode.com"]
};
const CHART_FACTORY_ABI = [
  "function virtualQuoteInit() view returns (uint256)",
  "function virtualTokenInit() view returns (uint256)",
  "function graduatedPool(address token) view returns (address)",
  "function v3Factory() view returns (address)",
  "function weth() view returns (address)",
  "event TokenCreated(address indexed token, address indexed creator, string name, string symbol, string metadataURI, uint256 buybackBps, uint256 communityBps, address communityWallet)",
  "event Buy(address indexed token, address indexed buyer, uint256 quoteInNet, uint256 fee, uint256 tokensOut)",
  "event Sell(address indexed token, address indexed seller, uint256 tokensIn, uint256 quoteOutGross, uint256 fee, uint256 quoteOutNet)",
  "event BuybackExecuted(address indexed token, uint256 nativeSpent, uint256 tokensBurned)",
  "event Graduated(address indexed token, address indexed pool, uint256 positionId, uint256 quoteToLP, uint256 tokensToLP, uint256 liquidity)"
];
/* The graduation pool fee tier: LaunchpadFactory.POOL_FEE (10000 =
 * 1%), fixed for every token. */
const CHART_POOL_FEE = 10000;
const CHART_POOL_ABI = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"
];
const CHART_V3_FACTORY_ABI = [
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)"
];
const SIDE_CODE = { buy: 0, sell: 1, buyback: 2 };
const CODE_SIDE = ["buy", "sell", "buyback"];
const PRICE_UP = "#3fb950";
const PRICE_DOWN = "#e5534b";

/* ---------- Pure series math (shared by the browser path and tests) ---------- */

/* Replays normalized events over the initial curve state.
 * events: [{ kind, block, index, trader, quoteInNet, fee, tokensOut,
 *            tokensIn, quoteOutGross, nativeSpent, tokensBurned }]
 * with BigInt amounts, sorted ascending by (block, index).
 * Returns { points, vq, vt } where each point is
 * { block, index, side, trader, priceWei (BigInt, spot price x 1e18
 * after the event), volWei (BigInt native), tokenWei (BigInt) }. */
function replayEvents(vq0, vt0, events) {
  let vq = vq0, vt = vt0;
  const points = [];
  for (const e of events) {
    let volWei, tokenWei;
    if (e.kind === "buy") {
      vq += e.quoteInNet; vt -= e.tokensOut;
      volWei = e.quoteInNet + e.fee; tokenWei = e.tokensOut;
    } else if (e.kind === "sell") {
      vq -= e.quoteOutGross; vt += e.tokensIn;
      volWei = e.quoteOutGross; tokenWei = e.tokensIn;
    } else if (e.kind === "buyback") {
      vq += e.nativeSpent; vt -= e.tokensBurned;
      volWei = e.nativeSpent; tokenWei = e.tokensBurned;
    } else { continue; }
    const priceWei = (vq * (10n ** 18n)) / vt;
    points.push({
      block: e.block, index: e.index, side: e.kind, trader: e.trader || null,
      priceWei, volWei, tokenWei,
      price: Number(priceWei) / 1e18, vol: Number(volWei) / 1e18
    });
  }
  return { points, vq, vt };
}

/* Price (native per token, x1e18 — the same scale as the curve
 * replay's priceWei) implied by a V3 pool's sqrtPriceX96, with both
 * pool assets at 18 decimals (LaunchToken and the wrapped native
 * always are). sqrtPriceX96 = sqrt(token1/token0) * 2^96 in raw
 * units, so the native-per-token price is (sqrtP/2^96)^2 when the
 * token is token0 and its reciprocal when the token is token1. */
const TWO_POW_192 = 2n ** 192n;
function poolPriceWeiFromSqrt(sqrtPriceX96, tokenIsToken0) {
  const s = BigInt(sqrtPriceX96);
  if (s <= 0n) return 0n;
  const sq = s * s;
  return tokenIsToken0
    ? (sq * (10n ** 18n)) / TWO_POW_192
    : (TWO_POW_192 * (10n ** 18n)) / sq;
}

function absBig(x) { return x < 0n ? -x : x; }

/* Normalizes one pool Swap event's args into a series point (minus
 * block/index/ts, which the scanner fills in). Pool amount deltas
 * are signed from the pool's perspective: the token amount flowing
 * INTO the pool means the trader sold, out of the pool means they
 * bought. Volume is the absolute native-side amount. A swap whose
 * recipient is the launchpad factory is its post-graduation
 * buyback and is labeled like the curve-period buybacks. */
function swapPointFromArgs(a, tokenIsToken0, factoryLc) {
  const amount0 = BigInt(a.amount0), amount1 = BigInt(a.amount1);
  const nativeAmt = tokenIsToken0 ? amount1 : amount0;
  const tokenAmt = tokenIsToken0 ? amount0 : amount1;
  const trader = String(a.recipient);
  let side = tokenAmt > 0n ? "sell" : "buy";
  if (factoryLc && trader.toLowerCase() === factoryLc) side = "buyback";
  const priceWei = poolPriceWeiFromSqrt(a.sqrtPriceX96, tokenIsToken0);
  const volWei = absBig(nativeAmt);
  return {
    side, trader, priceWei, volWei, tokenWei: absBig(tokenAmt),
    price: Number(priceWei) / 1e18, vol: Number(volWei) / 1e18
  };
}

/* Price change for a series. points carry { ts, price } (numbers).
 * Reference price: the last point at or before now - 24h (basis
 * "24h"); when the token has no trade that old — it is younger than
 * 24h, or all its trades are — the reference is the launch price
 * (basis "launch"), so the label never claims a 24h window that does
 * not exist. Returns null when there are no trades. */
function seriesChangeCalc(points, launchPrice, nowSec) {
  if (!points || !points.length) return null;
  const cur = points[points.length - 1].price;
  const cutoff = nowSec - 86400;
  let ref = null, basis = "launch";
  for (let i = points.length - 1; i >= 0; i--) {
    if (points[i].ts && points[i].ts <= cutoff) { ref = points[i].price; basis = "24h"; break; }
  }
  if (ref === null) ref = launchPrice;
  if (!ref || !isFinite(ref) || ref <= 0 || !isFinite(cur)) return null;
  return { pct: (cur / ref - 1) * 100, basis, refPrice: ref, curPrice: cur };
}

/* Native volume sums over trailing windows ending at nowSec.
 * points carry { ts, vol } (numbers, native units). */
function volumeWindowsCalc(points, nowSec) {
  const out = { m5: 0, h1: 0, h6: 0, h24: 0 };
  if (!points) return out;
  for (const p of points) {
    if (!p.ts) continue;
    const age = nowSec - p.ts;
    if (age < 0) continue;
    if (age <= 300) out.m5 += p.vol;
    if (age <= 3600) out.h1 += p.vol;
    if (age <= 21600) out.h6 += p.vol;
    if (age <= 86400) out.h24 += p.vol;
  }
  return out;
}

/* Buckets a point series into n equal time buckets over [fromTs, toTs].
 * Each bucket: { t0, close, vol } — close is the last trade price at or
 * before the bucket end, carried forward across empty buckets; buckets
 * before the first trade use launchPrice when given, else null. */
function bucketizeCalc(points, launchPrice, fromTs, toTs, n) {
  const width = (toTs - fromTs) / n;
  const buckets = [];
  for (let i = 0; i < n; i++) buckets.push({ t0: fromTs + i * width, close: null, vol: 0 });
  let last = launchPrice || null;
  let pi = 0;
  const sorted = points || [];
  for (let i = 0; i < n; i++) {
    const end = fromTs + (i + 1) * width;
    while (pi < sorted.length && sorted[pi].ts < end) {
      last = sorted[pi].price;
      // Trades before the window set the carried-in close but are
      // NOT volume of the first bucket.
      if (sorted[pi].ts >= fromTs) buckets[i].vol += sorted[pi].vol || 0;
      pi++;
    }
    // Trades exactly at toTs belong to the last bucket.
    if (i === n - 1) {
      while (pi < sorted.length && sorted[pi].ts <= toTs) {
        last = sorted[pi].price;
        if (sorted[pi].ts >= fromTs) buckets[i].vol += sorted[pi].vol || 0;
        pi++;
      }
    }
    buckets[i].close = last;
  }
  return buckets;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { replayEvents, seriesChangeCalc, volumeWindowsCalc, bucketizeCalc,
    poolPriceWeiFromSqrt, swapPointFromArgs };
}

/* ---------- Browser: providers, cache, scanning ---------- */

const chartProviderCache = new Map(); // chainId -> Promise<provider|null>
const seriesInflight = new Map();     // cache key -> Promise<series>

function chartLogProvidersFor(chainId) {
  const cfg = PADHAUS_CHAINS[chainId];
  const urls = [];
  if (cfg && cfg.rpcUrl) urls.push(cfg.rpcUrl);
  for (const u of CHART_FALLBACK_RPCS[chainId] || []) {
    if (!urls.includes(u)) urls.push(u);
  }
  return urls.map((u) => new ethers.JsonRpcProvider(u));
}

/* First RPC on this chain that actually serves eth_getLogs. */
function chartProviderFor(chainId) {
  if (!chartProviderCache.has(chainId)) {
    chartProviderCache.set(chainId, (async () => {
      const fAddr = factoryAddressFor(chainId);
      if (!fAddr) return null;
      for (const p of chartLogProvidersFor(chainId)) {
        try {
          const latest = await p.getBlockNumber();
          await p.getLogs({ address: fAddr, fromBlock: latest, toBlock: latest });
          return p;
        } catch (_) { /* this RPC cannot serve logs; try the next one */ }
      }
      return null;
    })());
  }
  return chartProviderCache.get(chainId);
}

function seriesCacheKey(chainId, tokenAddr) {
  return SERIES_CACHE_PREFIX + chainId + "." +
    (factoryAddressFor(chainId) || "").toLowerCase() + "." + String(tokenAddr).toLowerCase();
}

function loadSeriesCache(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const c = JSON.parse(raw);
    if (!c || c.v !== 2 || !Array.isArray(c.points)) return null;
    return c;
  } catch (_) { return null; }
}

function saveSeriesCache(key, cache) {
  try { localStorage.setItem(key, JSON.stringify(cache)); } catch (_) { /* storage full or unavailable */ }
}

function pointFromCacheRow(r) {
  return {
    block: r[0], ts: r[1],
    priceWei: BigInt(r[2]), volWei: BigInt(r[3]), tokenWei: BigInt(r[4]),
    side: CODE_SIDE[r[5]] || "buy", trader: r[6] || null,
    price: Number(BigInt(r[2])) / 1e18, vol: Number(BigInt(r[3])) / 1e18
  };
}

function cacheRowFromPoint(p) {
  return [p.block, p.ts || 0, p.priceWei.toString(), p.volWei.toString(),
    p.tokenWei.toString(), SIDE_CODE[p.side] ?? 0, p.trader || null];
}

/* Fills ts on points (which carry block numbers) by fetching block
 * timestamps for anchor blocks and interpolating linearly between
 * them — block times are near-linear on these chains, and anchors are
 * dense when the trade count is small (every block is fetched when
 * there are at most 150 distinct ones). anchorBefore, when given, is
 * a { block, ts } point known to precede all the given points. */
async function resolvePointTimes(provider, points, anchorBefore) {
  const need = points.filter((p) => !p.ts);
  if (!need.length) return;
  const blocks = [...new Set(need.map((p) => p.block))].sort((a, b) => a - b);
  const MAX_ANCHORS = 150;
  let anchorBlocks = blocks;
  if (blocks.length > MAX_ANCHORS) {
    const step = Math.ceil(blocks.length / MAX_ANCHORS);
    anchorBlocks = blocks.filter((_, i) => i % step === 0);
    if (anchorBlocks[anchorBlocks.length - 1] !== blocks[blocks.length - 1]) {
      anchorBlocks.push(blocks[blocks.length - 1]);
    }
  }
  const anchors = [];
  if (anchorBefore && anchorBefore.ts) anchors.push({ block: anchorBefore.block, ts: anchorBefore.ts });
  await Promise.all(anchorBlocks.map(async (bn) => {
    try {
      const b = await provider.getBlock(bn);
      if (b) anchors.push({ block: bn, ts: b.timestamp });
    } catch (_) { /* leave unresolved; interpolation uses the rest */ }
  }));
  anchors.sort((a, b) => a.block - b.block);
  if (!anchors.length) return;
  for (const p of need) {
    let ts = null;
    if (p.block <= anchors[0].block) ts = anchors[0].ts;
    else if (p.block >= anchors[anchors.length - 1].block) ts = anchors[anchors.length - 1].ts;
    else {
      for (let i = 1; i < anchors.length; i++) {
        if (p.block <= anchors[i].block) {
          const a = anchors[i - 1], b = anchors[i];
          ts = b.block > a.block
            ? Math.round(a.ts + ((p.block - a.block) * (b.ts - a.ts)) / (b.block - a.block))
            : b.ts;
          break;
        }
      }
    }
    if (ts) p.ts = ts;
  }
  // Timestamps must be non-decreasing along the series.
  let prev = anchorBefore && anchorBefore.ts ? anchorBefore.ts : 0;
  for (const p of points) {
    if (p.ts) { if (p.ts < prev) p.ts = prev; prev = p.ts; }
  }
}

/* Resolves the graduation pool for a token: the factory's
 * graduatedPool mapping first, then the V3 factory's getPool with
 * the factory's own v3Factory()/weth() getters and the fixed 1%
 * tier. Returns null when no pool exists (or none can be read). */
async function resolvePoolAddress(factory, tokenAddr) {
  try {
    const p = await factory.graduatedPool(tokenAddr);
    if (p && String(p) !== ethers.ZeroAddress) return String(p);
  } catch (_) { /* fall through to the getPool derivation */ }
  try {
    const [v3Addr, wethAddr] = await Promise.all([factory.v3Factory(), factory.weth()]);
    const v3 = new ethers.Contract(v3Addr, CHART_V3_FACTORY_ABI, factory.runner);
    const p = await v3.getPool(tokenAddr, wethAddr, CHART_POOL_FEE);
    if (p && String(p) !== ethers.ZeroAddress) return String(p);
  } catch (_) { /* no pool resolvable */ }
  return null;
}

/* Scans pool Swap logs over [fromBlock, latest], chunked like the
 * curve scans. Returns { points, lastBlock } where lastBlock is the
 * last fully scanned block; an RPC failure mid-way keeps the last
 * good boundary so the next visit resumes there. Points carry no
 * ts yet; the caller resolves times. */
async function scanPoolSwaps(provider, poolAddr, tokenIsToken0, factoryLc, fromBlock, latest) {
  const iface = new ethers.Interface(CHART_POOL_ABI);
  const topic = iface.getEvent("Swap").topicHash;
  const points = [];
  let chunk = CHART_SCAN_CHUNK;
  let lastBlock = fromBlock - 1;
  let from = fromBlock;
  while (from <= latest) {
    const to = Math.min(from + chunk - 1, latest);
    let logs;
    try {
      logs = await provider.getLogs({ address: poolAddr, topics: [topic], fromBlock: from, toBlock: to });
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/range|size|exceed/i.test(msg) && chunk > 500) {
        chunk = Math.max(500, Math.floor(chunk / 2));
        continue; // same window, smaller chunks
      }
      break; // keep the last good boundary; the next visit resumes there
    }
    for (const log of logs) {
      let parsed;
      try { parsed = iface.parseLog({ topics: log.topics, data: log.data }); } catch (_) { continue; }
      if (!parsed) continue;
      const pt = swapPointFromArgs(parsed.args, tokenIsToken0, factoryLc);
      pt.block = log.blockNumber;
      pt.index = log.index !== undefined ? log.index : (log.logIndex || 0);
      pt.ts = 0;
      points.push(pt);
    }
    lastBlock = to;
    from = to + 1;
  }
  points.sort((a, b) => (a.block - b.block) || (a.index - b.index));
  return { points, lastBlock };
}

function normalizeLog(parsed, log) {
  const a = parsed.args;
  const base = {
    block: log.blockNumber,
    index: log.index !== undefined ? log.index : (log.logIndex || 0)
  };
  if (parsed.name === "Buy") {
    return Object.assign(base, { kind: "buy", trader: String(a.buyer),
      quoteInNet: a.quoteInNet, fee: a.fee, tokensOut: a.tokensOut });
  }
  if (parsed.name === "Sell") {
    return Object.assign(base, { kind: "sell", trader: String(a.seller),
      tokensIn: a.tokensIn, quoteOutGross: a.quoteOutGross });
  }
  if (parsed.name === "BuybackExecuted") {
    return Object.assign(base, { kind: "buyback", trader: null,
      nativeSpent: a.nativeSpent, tokensBurned: a.tokensBurned });
  }
  return null;
}

/* Fetches (or resumes) the full price series for one token: the
 * bonding-curve replay, stitched with the V3 pool's Swap replay
 * when the token has graduated. Resolves with { state: "ok" |
 * "unavailable" | "error", points, launchPrice, createdBlock,
 * createdAt, graduated, pool, poolIncluded } and never rejects.
 * poolIncluded is true when the pool period is covered by the
 * series (a graduated token with no pool trades yet counts as
 * included: there is simply nothing after the seam). Points carry
 * BigInt priceWei/volWei/tokenWei plus numeric price/vol (native
 * units) and ts (unix seconds, 0 when unresolved). */
async function fetchTokenSeries(chainId, tokenAddr) {
  const key = seriesCacheKey(chainId, tokenAddr);
  if (seriesInflight.has(key)) return seriesInflight.get(key);
  const promise = fetchTokenSeriesInner(chainId, tokenAddr, key)
    .catch(() => ({ state: "error", points: [], launchPrice: null, createdBlock: null, createdAt: null, graduated: false, pool: null, poolIncluded: false }));
  seriesInflight.set(key, promise);
  try { return await promise; } finally { seriesInflight.delete(key); }
}

async function fetchTokenSeriesInner(chainId, tokenAddr, key) {
  const fAddr = factoryAddressFor(chainId);
  if (!fAddr) return { state: "unavailable", points: [], launchPrice: null, createdBlock: null, createdAt: null, graduated: false, pool: null, poolIncluded: false };
  const provider = await chartProviderFor(chainId);
  if (!provider) return { state: "error", points: [], launchPrice: null, createdBlock: null, createdAt: null, graduated: false, pool: null, poolIncluded: false };
  const factory = new ethers.Contract(fAddr, CHART_FACTORY_ABI, provider);
  const [vq0, vt0] = await Promise.all([factory.virtualQuoteInit(), factory.virtualTokenInit()]);
  const launchPrice = Number(vq0) / Number(vt0);
  const iface = new ethers.Interface(CHART_FACTORY_ABI);
  const tokenTopic = ethers.zeroPadValue(tokenAddr, 32);
  const tradeTopics = [[
    iface.getEvent("Buy").topicHash,
    iface.getEvent("Sell").topicHash,
    iface.getEvent("BuybackExecuted").topicHash,
    iface.getEvent("Graduated").topicHash
  ], tokenTopic];
  const latest = await provider.getBlockNumber();

  let cache = loadSeriesCache(key);
  if (cache && (cache.vq0 !== vq0.toString() || cache.vt0 !== vt0.toString())) cache = null;

  let points, vq, vt, lastBlock, createdBlock, createdAt, graduated;
  let pool = null, gradBlock = null, poolLastBlock = null, poolTokenIsToken0 = null, poolIncluded = false;

  /* Pool-period stitching: resolves the graduation pool if needed,
   * scans any Swap logs not yet covered, resolves their times
   * against the last earlier point, and merges everything into one
   * (block, index)-ordered series. Best-effort: any failure leaves
   * the curve series untouched and poolIncluded false. */
  const stitchPool = async () => {
    if (!graduated) { poolIncluded = false; return; }
    try {
      if (!pool) pool = await resolvePoolAddress(factory, tokenAddr);
      if (!pool) { poolIncluded = false; return; }
      if (poolTokenIsToken0 === null) {
        const poolC = new ethers.Contract(pool, CHART_POOL_ABI, provider);
        const t0 = await poolC.token0();
        poolTokenIsToken0 = String(t0).toLowerCase() === String(tokenAddr).toLowerCase();
      }
      const fromBlock = poolLastBlock !== null ? poolLastBlock + 1
        : (gradBlock !== null ? gradBlock : 0);
      if (fromBlock > latest) { poolIncluded = true; return; }
      const scanned = await scanPoolSwaps(provider, pool, poolTokenIsToken0, fAddr.toLowerCase(), fromBlock, latest);
      if (scanned.lastBlock < fromBlock) { poolIncluded = false; return; } // the first chunk failed outright
      if (scanned.points.length) {
        const anchor = points.length ? { block: points[points.length - 1].block, ts: points[points.length - 1].ts } : null;
        await resolvePointTimes(provider, scanned.points, anchor);
        points = points.concat(scanned.points).sort((a, b) => (a.block - b.block) || (a.index - b.index));
      }
      poolLastBlock = scanned.lastBlock;
      poolIncluded = true;
    } catch (_) { poolIncluded = false; }
  };

  const saveAll = () => {
    cache = {
      v: 2, vq0: vq0.toString(), vt0: vt0.toString(),
      vq: vq.toString(), vt: vt.toString(), lastBlock,
      createdBlock, createdAt, graduated,
      pool, gradBlock, poolLastBlock, poolTokenIsToken0,
      points: points.map(cacheRowFromPoint)
    };
    saveSeriesCache(key, cache);
  };

  if (cache) {
    points = cache.points.map(pointFromCacheRow);
    vq = BigInt(cache.vq); vt = BigInt(cache.vt);
    lastBlock = cache.lastBlock;
    createdBlock = cache.createdBlock; createdAt = cache.createdAt;
    graduated = !!cache.graduated;
    pool = cache.pool || null;
    gradBlock = cache.gradBlock !== undefined ? cache.gradBlock : null;
    poolLastBlock = cache.poolLastBlock !== undefined ? cache.poolLastBlock : null;
    poolTokenIsToken0 = cache.poolTokenIsToken0 !== undefined ? cache.poolTokenIsToken0 : null;
  } else {
    // First visit: walk backwards until the TokenCreated log turns up
    // (the start of this token's history), collecting trade logs on
    // the way. Without the creation point the replay cannot be exact,
    // so giving up is preferred over a wrong series.
    const allTopics = [[
      iface.getEvent("TokenCreated").topicHash,
      iface.getEvent("Buy").topicHash,
      iface.getEvent("Sell").topicHash,
      iface.getEvent("BuybackExecuted").topicHash,
      iface.getEvent("Graduated").topicHash
    ], tokenTopic];
    const events = [];
    let found = false;
    graduated = false;
    createdBlock = null;
    let chunk = CHART_SCAN_CHUNK;
    let to = latest;
    let scanned = 0;
    while (to >= 0 && scanned < CHART_MAX_BACKWARD_CHUNKS && !found) {
      const from = Math.max(0, to - chunk + 1);
      let logs;
      try {
        logs = await provider.getLogs({ address: fAddr, topics: allTopics, fromBlock: from, toBlock: to });
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/range|size|exceed/i.test(msg) && chunk > 500) {
          chunk = Math.max(500, Math.floor(chunk / 2));
          continue; // same window, smaller chunks
        }
        break;
      }
      for (const log of logs) {
        let parsed;
        try { parsed = iface.parseLog({ topics: log.topics, data: log.data }); } catch (_) { continue; }
        if (!parsed) continue;
        if (parsed.name === "TokenCreated") { found = true; createdBlock = log.blockNumber; }
        else if (parsed.name === "Graduated") {
          graduated = true;
          gradBlock = log.blockNumber;
          if (parsed.args && parsed.args.pool) pool = String(parsed.args.pool);
        }
        else {
          const ev = normalizeLog(parsed, log);
          if (ev) events.push(ev);
        }
      }
      to = from - 1;
      scanned++;
    }
    if (!found) {
      return { state: "error", points: [], launchPrice, createdBlock: null, createdAt: null, graduated: false, pool: null, poolIncluded: false };
    }
    events.sort((a, b) => (a.block - b.block) || (a.index - b.index));
    const replayed = replayEvents(vq0, vt0, events);
    points = replayed.points;
    vq = replayed.vq; vt = replayed.vt;
    lastBlock = latest;
    createdAt = null;
    await resolvePointTimes(provider, points, null);
    if (createdBlock !== null) {
      try {
        const b = await provider.getBlock(createdBlock);
        if (b) createdAt = b.timestamp;
      } catch (_) { /* the UI falls back to the first trade time */ }
    }
    await stitchPool();
    saveAll();
    return { state: "ok", points, launchPrice, createdBlock, createdAt, graduated, pool, poolIncluded };
  }

  // Resume: forward delta scan from the last scanned block.
  if (lastBlock < latest) {
    const events = [];
    let chunk = CHART_SCAN_CHUNK;
    let from = lastBlock + 1;
    while (from <= latest) {
      const to = Math.min(from + chunk - 1, latest);
      let logs;
      try {
        logs = await provider.getLogs({ address: fAddr, topics: tradeTopics, fromBlock: from, toBlock: to });
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/range|size|exceed/i.test(msg) && chunk > 500) {
          chunk = Math.max(500, Math.floor(chunk / 2));
          continue;
        }
        break; // keep the last good boundary; the next visit resumes there
      }
      for (const log of logs) {
        let parsed;
        try { parsed = iface.parseLog({ topics: log.topics, data: log.data }); } catch (_) { continue; }
        if (!parsed) continue;
        if (parsed.name === "Graduated") {
          // The token graduated between visits; the stitch below
          // picks the series up from the pool.
          graduated = true;
          gradBlock = log.blockNumber;
          if (parsed.args && parsed.args.pool) pool = String(parsed.args.pool);
          continue;
        }
        const ev = normalizeLog(parsed, log);
        if (ev) events.push(ev);
      }
      lastBlock = to;
      from = to + 1;
    }
    if (events.length) {
      events.sort((a, b) => (a.block - b.block) || (a.index - b.index));
      const anchor = points.length ? { block: points[points.length - 1].block, ts: points[points.length - 1].ts } : null;
      const replayed = replayEvents(vq, vt, events);
      vq = replayed.vq; vt = replayed.vt;
      await resolvePointTimes(provider, replayed.points, anchor);
      points = points.concat(replayed.points);
    }
    await stitchPool();
    saveAll();
  } else if (graduated) {
    // Curve state is current, but a previous visit may have left
    // the pool scan incomplete; finish it now.
    await stitchPool();
    saveAll();
  }
  return { state: "ok", points, launchPrice, createdBlock, createdAt, graduated, pool, poolIncluded };
}

/* Small concurrency queue so a homepage full of tokens does not fire
 * a dozen history scans at once. */
const seriesQueue = [];
let seriesActive = 0;
function queueTokenSeries(chainId, tokenAddr) {
  return new Promise((resolve) => {
    seriesQueue.push({ chainId, tokenAddr, resolve });
    pumpSeriesQueue();
  });
}
function pumpSeriesQueue() {
  while (seriesActive < 2 && seriesQueue.length) {
    const job = seriesQueue.shift();
    seriesActive++;
    fetchTokenSeries(job.chainId, job.tokenAddr)
      .then(job.resolve)
      .catch(() => job.resolve({ state: "error", points: [] }))
      .finally(() => { seriesActive--; pumpSeriesQueue(); });
  }
}

/* ---------- Renderers ---------- */

function fmtChartPrice(x) {
  if (!isFinite(x) || x <= 0) return "—";
  if (x >= 0.01) return x.toLocaleString("en-US", { maximumFractionDigits: 6 });
  if (x >= 0.0001) return x.toFixed(6);
  if (x >= 0.000001) return x.toFixed(8);
  return x.toExponential(2);
}

function fmtChangePct(pct) {
  if (pct === null || pct === undefined || !isFinite(pct)) return "";
  const sign = pct > 0 ? "+" : pct < 0 ? "-" : "";
  return sign + Math.abs(pct).toFixed(2) + "%";
}

function changeColor(pct) { return pct >= 0 ? PRICE_UP : PRICE_DOWN; }

/* Homepage sparkline: the last 24h of the series (or the whole series
 * when the token is younger), starting from the launch price point
 * when the creation time is known. Returns an SVG string, or "" when
 * there is nothing honest to draw. */
function sparklineSvg(series, nowSec) {
  const pts = (series.points || []).filter((p) => p.ts);
  if (!pts.length) return "";
  const cutoff = nowSec - 86400;
  let win = pts.filter((p) => p.ts >= cutoff);
  if (!win.length) win = pts.slice(-2);
  const draw = [];
  if (series.createdAt && series.launchPrice && win[0].ts > series.createdAt) {
    draw.push({ ts: series.createdAt, price: series.launchPrice });
  }
  for (const p of win) draw.push({ ts: p.ts, price: p.price });
  const W = 120, H = 32, pad = 2;
  const t0 = draw[0].ts, t1 = draw[draw.length - 1].ts;
  let min = Infinity, max = -Infinity;
  for (const p of draw) { if (p.price < min) min = p.price; if (p.price > max) max = p.price; }
  if (max > min) { const d = (max - min) * 0.12; min -= d; max += d; }
  else { const d = Math.max(max * 0.05, 1e-18); min -= d; max += d; }
  const X = (t) => (t1 > t0 ? pad + ((t - t0) / (t1 - t0)) * (W - 2 * pad) : W / 2);
  const Y = (v) => pad + (1 - (v - min) / (max - min)) * (H - 2 * pad);
  const change = seriesChangeCalc(pts, series.launchPrice, nowSec);
  const color = change ? changeColor(change.pct) : "#7f8ca0";
  let s = '<svg class="sparkline" viewBox="0 0 ' + W + " " + H + '" width="' + W + '" height="' + H + '" role="img" aria-label="Price history">';
  if (draw.length === 1) {
    s += '<line x1="' + pad + '" y1="' + Y(draw[0].price).toFixed(1) + '" x2="' + (W - pad) + '" y2="' + Y(draw[0].price).toFixed(1) + '" stroke="' + color + '" stroke-width="1.5" stroke-dasharray="4 3"/>';
    s += '<circle cx="' + X(draw[0].ts).toFixed(1) + '" cy="' + Y(draw[0].price).toFixed(1) + '" r="2.5" fill="' + color + '"/>';
  } else {
    const line = draw.map((p) => X(p.ts).toFixed(1) + "," + Y(p.price).toFixed(1)).join(" ");
    const area = pad + "," + (H - pad) + " " + line + " " + (W - pad) + "," + (H - pad);
    s += '<polygon points="' + area + '" fill="' + color + '" opacity="0.14"/>';
    s += '<polyline points="' + line + '" fill="none" stroke="' + color + '" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>';
    const last = draw[draw.length - 1];
    s += '<circle cx="' + X(last.ts).toFixed(1) + '" cy="' + Y(last.price).toFixed(1) + '" r="2.4" fill="' + color + '"/>';
  }
  s += "</svg>";
  return s;
}

const CHART_RANGES = {
  "1h": { seconds: 3600, buckets: 60 },
  "6h": { seconds: 21600, buckets: 72 },
  "24h": { seconds: 86400, buckets: 96 },
  "7d": { seconds: 604800, buckets: 84 },
  "all": { seconds: 0, buckets: 96 }
};

function chartTimeLabel(ts, rangeKey) {
  const d = new Date(ts * 1000);
  if (rangeKey === "7d" || rangeKey === "all") {
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  return d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
}

/* Token page chart: price area line with the chain accent, volume
 * bars directly underneath on the same time buckets and x scale.
 * usdRate, when given, is the native coin's USD price: bucket
 * volumes are scaled by it, so bar heights are USD volume per bucket
 * (a constant rate per chain leaves the proportions identical to the
 * native scaling, but the axis is then honestly labeled in USD).
 * Without a rate the bars stay native-scaled and unlabeled by
 * currency. */
function mainChartSvg(series, rangeKey, nowSec, accent, usdRate) {
  const pts = (series.points || []).filter((p) => p.ts);
  if (!pts.length) return "";
  const range = CHART_RANGES[rangeKey] || CHART_RANGES["24h"];
  const lastTs = pts[pts.length - 1].ts;
  const to = Math.max(nowSec, lastTs);
  let from;
  if (rangeKey === "all") {
    from = series.createdAt || pts[0].ts;
    if (to - from < 3600) from = to - 3600;
  } else {
    from = to - range.seconds;
  }
  const buckets = bucketizeCalc(pts, series.launchPrice, from, to, range.buckets);
  const volScale = (usdRate && isFinite(usdRate) && usdRate > 0) ? usdRate : 1;
  for (const b of buckets) b.vol *= volScale;
  const W = 720, priceH = 190, volH = 46, gap = 10, padT = 16, padB = 20;
  const H = padT + priceH + gap + volH + padB;
  const iw = W;
  let min = Infinity, max = -Infinity, maxVol = 0;
  for (const b of buckets) {
    if (b.close !== null) { if (b.close < min) min = b.close; if (b.close > max) max = b.close; }
    if (b.vol > maxVol) maxVol = b.vol;
  }
  if (!isFinite(min)) return "";
  if (max > min) { const d = (max - min) * 0.08; min -= d; max += d; }
  else { const d = Math.max(max * 0.05, 1e-18); min -= d; max += d; }
  const Y = (v) => padT + (1 - (v - min) / (max - min)) * priceH;
  const volTop = padT + priceH + gap;
  const bw = iw / buckets.length;
  let s = '<svg class="price-chart main-chart" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Price and volume chart">';
  s += '<defs><linearGradient id="chartFill" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0%" stop-color="' + accent + '" stop-opacity="0.32"/>' +
    '<stop offset="100%" stop-color="' + accent + '" stop-opacity="0.02"/></linearGradient></defs>';
  // Volume bars first (behind the price area baseline).
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i];
    if (b.vol <= 0 || maxVol <= 0) continue;
    const prev = i > 0 ? buckets[i - 1].close : series.launchPrice;
    const up = b.close === null || prev === null || b.close >= prev;
    const h = Math.max(1, (b.vol / maxVol) * volH);
    s += '<rect x="' + (i * bw + bw * 0.15).toFixed(1) + '" y="' + (volTop + volH - h).toFixed(1) +
      '" width="' + (bw * 0.7).toFixed(1) + '" height="' + h.toFixed(1) + '" fill="' +
      (up ? PRICE_UP : PRICE_DOWN) + '" opacity="0.55"/>';
  }
  // Price line + area from bucket closes.
  const ptsXY = [];
  for (let i = 0; i < buckets.length; i++) {
    if (buckets[i].close === null) continue;
    ptsXY.push([((i + 0.5) * bw), Y(buckets[i].close)]);
  }
  if (ptsXY.length === 1) {
    s += '<line x1="0" y1="' + ptsXY[0][1].toFixed(1) + '" x2="' + W + '" y2="' + ptsXY[0][1].toFixed(1) + '" stroke="' + accent + '" stroke-width="1.6" stroke-dasharray="5 4"/>';
    s += '<circle cx="' + ptsXY[0][0].toFixed(1) + '" cy="' + ptsXY[0][1].toFixed(1) + '" r="3.2" fill="' + accent + '"/>';
  } else if (ptsXY.length > 1) {
    const line = ptsXY.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
    const baseY = (padT + priceH).toFixed(1);
    s += '<polygon points="' + ptsXY[0][0].toFixed(1) + "," + baseY + " " + line + " " + ptsXY[ptsXY.length - 1][0].toFixed(1) + "," + baseY + '" fill="url(#chartFill)"/>';
    s += '<polyline points="' + line + '" fill="none" stroke="' + accent + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
    const last = ptsXY[ptsXY.length - 1];
    s += '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="3.2" fill="' + accent + '"/>';
  }
  // Axis labels: price extremes (top-left / under the price area) and
  // the window's time bounds.
  let rawMin = Infinity, rawMax = -Infinity;
  for (const b of buckets) if (b.close !== null) { if (b.close < rawMin) rawMin = b.close; if (b.close > rawMax) rawMax = b.close; }
  s += '<text class="axis-label" x="2" y="12">' + fmtChartPrice(rawMax) + "</text>";
  s += '<text class="axis-label" x="2" y="' + (volTop - 3) + '">' + fmtChartPrice(rawMin) + "</text>";
  s += '<text class="axis-label" x="2" y="' + (H - 5) + '">' + chartTimeLabel(from, rangeKey) + "</text>";
  s += '<text class="axis-label" x="' + (W - 2) + '" y="' + (H - 5) + '" text-anchor="end">' + chartTimeLabel(to, rangeKey) + "</text>";
  s += '<text class="axis-label" x="' + (W - 2) + '" y="' + (volTop - 3) + '" text-anchor="end">' + (volScale !== 1 ? "Volume (USD)" : "Volume") + "</text>";
  s += "</svg>";
  return s;
}

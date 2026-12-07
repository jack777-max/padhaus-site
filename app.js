/* Padhaus — multi-chain front end.
 * Network configuration lives in chains.js (PADHAUS_CHAINS): chainId ->
 * { name, rpcUrl, factoryAddress, nativeSymbol, explorerUrl }.
 * Reads go through the active chain's public RPC; writes go through the
 * connected wallet (a browser wallet extension, or a mobile wallet via
 * WalletConnect), pointed at the active chain.
 * The active chain is picked in the #chainSwitcher dropdown in the header,
 * stored in localStorage, and can be forced with the URL parameter
 * ?chain=<chainId>. An unknown chain id falls back to the default chain.
 * A chain whose factoryAddress is null = not deployed yet: the UI marks it
 * "not deployed yet" and disables all write actions.
 */
const FACTORY_ABI = [
  "function tokenCount() view returns (uint256)",
  "function allTokens(uint256) view returns (address)",
  "function getCurve(address) view returns (tuple(address creator, string metadataURI, uint256 virtualQuote, uint256 virtualToken, uint256 realQuote, uint256 tokensSold, bool graduated, uint256 feeBpsSnapshot, uint256 graduationFeeBpsSnapshot, uint256 buybackBps, uint256 communityBps, address communityWallet))",
  "function spotPrice(address) view returns (uint256)",
  "function quoteBuy(address, uint256) view returns (uint256 tokensOut, uint256 fee)",
  "function quoteSell(address, uint256) view returns (uint256 netOut, uint256 fee)",
  "function creatorFees(address) view returns (uint256)",
  "function claimCreatorFees(address token)",
  "function communityFees(address) view returns (uint256)",
  "function buybackBalance(address) view returns (uint256)",
  "function executeBuyback(address token)",
  "function claimCommunityFees(address token)",
  "function graduationThreshold() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function createToken(string name_, string symbol_, string metadataURI, uint256 feeBps_, uint256 buybackBps_, uint256 communityBps_, address communityWallet_) payable returns (address)",
  "function buy(address token, uint256 minTokensOut) payable",
  "function sell(address token, uint256 tokenAmount, uint256 minQuoteOut)",
  "event TokenCreated(address indexed token, address indexed creator, string name, string symbol, string metadataURI, uint256 buybackBps, uint256 communityBps, address communityWallet)",
  "event Buy(address indexed token, address indexed buyer, uint256 quoteInNet, uint256 fee, uint256 tokensOut)",
  "event Sell(address indexed token, address indexed seller, uint256 tokensIn, uint256 quoteOutGross, uint256 fee, uint256 quoteOutNet)",
  "event Graduated(address indexed token, address indexed pool, uint256 positionId, uint256 quoteToLP, uint256 tokensToLP, uint256 liquidity)"
];
const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)"
];
const STAKING_ABI = [
  "function stakingToken() view returns (address)",
  "function totalStaked() view returns (uint256)",
  "function totalRewardsDeposited() view returns (uint256)",
  "function totalRewardsClaimed() view returns (uint256)",
  "function undistributedRewards() view returns (uint256)",
  "function stakedOf(address) view returns (uint256)",
  "function claimableOf(address) view returns (uint256)",
  "function shareBpsOf(address) view returns (uint256)",
  "function stake(uint256 amount)",
  "function unstake(uint256 amount)",
  "function claim() returns (uint256)"
];

/* ---------- Active chain ---------- */

function resolveInitialChainId() {
  const fromUrl = new URLSearchParams(location.search).get("chain");
  if (fromUrl && PADHAUS_CHAINS[Number(fromUrl)]) return Number(fromUrl);
  try {
    const saved = Number(localStorage.getItem("padhaus.chainId"));
    if (saved && PADHAUS_CHAINS[saved]) return saved;
  } catch (_) { /* localStorage unavailable */ }
  return PADHAUS_DEFAULT_CHAIN_ID;
}

let activeChainId = resolveInitialChainId();
const readProviders = new Map(); // chainId -> ethers.JsonRpcProvider

function getActiveChainId() { return activeChainId; }

function getChain(chainId) {
  return PADHAUS_CHAINS[chainId ?? activeChainId] || null;
}

function nativeSymbol() { return getChain().nativeSymbol; }

/* Factory address for ANY chain (used by the grouped homepage discovery). */
function factoryAddressFor(chainId) {
  const cfg = getChain(chainId);
  return (cfg && cfg.factoryAddress) || null;
}

function factoryAddress() { return factoryAddressFor(activeChainId); }

function isDeployed() { return !!factoryAddress(); }

/* Kept as a no-op so the pages' boot sequences stay unchanged: chain
 * configuration comes from chains.js alone now. */
async function loadDeployment() { return null; }

function getReadProviderFor(chainId) {
  const cfg = getChain(chainId);
  if (!cfg || !cfg.rpcUrl) return null; // chain has no public RPC yet (e.g. Zero before mainnet)
  if (!readProviders.has(chainId)) {
    readProviders.set(chainId, new ethers.JsonRpcProvider(cfg.rpcUrl));
  }
  return readProviders.get(chainId);
}

function getReadProvider() { return getReadProviderFor(activeChainId); }

function getReadFactoryFor(chainId) {
  const addr = factoryAddressFor(chainId);
  if (!addr) return null;
  return new ethers.Contract(addr, FACTORY_ABI, getReadProviderFor(chainId));
}

function getReadFactory() { return getReadFactoryFor(activeChainId); }

function getReadTokenFor(tokenAddr, chainId) {
  return new ethers.Contract(tokenAddr, ERC20_ABI, getReadProviderFor(chainId));
}

function getReadToken(tokenAddr) { return getReadTokenFor(tokenAddr, activeChainId); }

/* ---------- Staking (PhausStaking) ---------- */

function stakingAddressFor(chainId) {
  const cfg = getChain(chainId);
  return (cfg && cfg.stakingAddress) || null;
}

function stakingAddress() { return stakingAddressFor(activeChainId); }

function isStakingLive() { return !!stakingAddress(); }

function getReadStaking() {
  const addr = stakingAddress();
  if (!addr) return null;
  return new ethers.Contract(addr, STAKING_ABI, getReadProvider());
}

function getWriteStaking(signer) {
  const addr = stakingAddress();
  if (!addr) throw new Error("Staking is not live on " + getChain().name + " yet.");
  return new ethers.Contract(addr, STAKING_ABI, signer);
}

/* ---------- Wallet / RPC error inspection ----------
 * In-app wallet browsers (Bitget especially) do not throw standard
 * EIP-1193 errors: codes arrive nested (error.data.code), as numeric
 * strings, or the rejection is a plain object with no code and no
 * message at all. Reading only error.code / error.message misses those
 * shapes — for an unfamiliar chain that meant the 4902 case
 * was never detected, the add-chain offer never happened, and the
 * failure only surfaced later inside ethers as the meaningless
 * "could not coalesce error". These helpers walk the common shapes
 * defensively and never throw themselves. */
/* The objects that may carry a code/message somewhere inside a
 * wallet error: the error itself plus the standard nesting spots.
 * Detection must scan ALL of them: Bitget wraps the specific code
 * (4902) inside data while the top level carries a generic -32603,
 * so stopping at the first candidate found misses it. */
function rpcErrorCandidates(e) {
  return [
    e,
    e && e.data,
    e && e.error,
    e && e.info && e.info.error,
    e && e.payload && e.payload.error,
    e && e.data && e.data.originalError
  ];
}

function extractRpcErrorCodes(e) {
  const out = [];
  for (const o of rpcErrorCandidates(e)) {
    const c = o && o.code;
    if (typeof c === "number" && isFinite(c)) out.push(c);
    else if (typeof c === "string" && /^-?\d+$/.test(c)) out.push(parseInt(c, 10));
  }
  return out;
}

function extractRpcErrorCode(e) {
  const all = extractRpcErrorCodes(e);
  return all.length ? all[0] : undefined;
}

function extractRpcErrorMessage(e) {
  const parts = [];
  for (const o of rpcErrorCandidates(e)) {
    if (o && typeof o.message === "string" && o.message) parts.push(o.message);
  }
  return parts.join(" ");
}

/* 4902 = the wallet does not know the chain yet (EIP-3085). Some
 * wallets report the same situation only as a message. */
function isUnknownChainError(e) {
  if (extractRpcErrorCodes(e).includes(4902)) return true;
  return /unrecognized chain|chain.*not (added|found|supported)|unknown chain|has not been added/i
    .test(extractRpcErrorMessage(e));
}

/* 4001 = the user rejected the request in the wallet (EIP-1193);
 * ethers reports the same thing as code "ACTION_REJECTED". */
function isUserRejection(e) {
  if (e && e.code === "ACTION_REJECTED") return true;
  if (extractRpcErrorCodes(e).includes(4001)) return true;
  return /user (rejected|denied)|rejected by user/i.test(extractRpcErrorMessage(e));
}

/* wallet_addEthereumChain parameters for a site chain, built from the
 * chains.js entry. Every registered chain carries name, nativeName,
 * nativeSymbol, rpcUrl and explorerUrl, so the parameter set is
 * complete for all of them (audited 2026-12-07). */
function addChainParams(chainId) {
  const cfg = getChain(chainId);
  const params = {
    chainId: "0x" + chainId.toString(16),
    chainName: cfg.name,
    nativeCurrency: { name: cfg.nativeName, symbol: cfg.nativeSymbol, decimals: 18 }
  };
  if (cfg.rpcUrl) params.rpcUrls = [cfg.rpcUrl];
  if (cfg.explorerUrl) params.blockExplorerUrls = [cfg.explorerUrl];
  return params;
}

/* Ask a wallet to switch to a given chain; if the wallet does not know
 * the chain yet, offer to add it from the chains.js configuration.
 * Works over any EIP-1193 provider: the injected browser wallet or a
 * WalletConnect session. All requests go to the raw provider and all
 * error inspection goes through the defensive helpers above, so
 * non-standard wallet error shapes cannot slip past the 4902
 * detection or turn into raw library errors further down the line. */
async function ensureWalletChainOn(eip1193, chainId) {
  const hexId = "0x" + chainId.toString(16);
  const rawSwitch = () => eip1193.request({
    method: "wallet_switchEthereumChain",
    params: [{ chainId: hexId }]
  });
  try {
    await rawSwitch();
  } catch (e) {
    if (isUserRejection(e)) throw e;
    if (isUnknownChainError(e)) {
      // Add the chain, then ask for the switch again: adding does not
      // switch on every wallet (Bitget adds without switching).
      await eip1193.request({
        method: "wallet_addEthereumChain",
        params: [addChainParams(chainId)]
      });
      try { await rawSwitch(); } catch (_) { /* the caller re-reads the live chain and decides */ }
      return;
    }
    if (extractRpcErrorCode(e) === undefined) {
      // Unstructured failure (no code anywhere): some in-app wallets
      // throw a bare object for a switch that succeeds on a second
      // attempt. Retry exactly once; a second failure propagates.
      await rawSwitch();
      return;
    }
    throw e;
  }
}

/* Backwards-compatible wrapper: switch the injected browser wallet. */
async function ensureWalletChain(chainId) {
  return ensureWalletChainOn(window.ethereum, chainId);
}

/* ---------- Write-time chain guard ----------
 * The hard guarantee behind every state-changing transaction on the
 * site (launch, buy, sell, claims, buyback, stake, unstake): the
 * wallet must be on the chain the action targets at the moment of the
 * click, not just whenever it happened to connect.
 *
 * Why this exists (bug, 2026-12-07): a silently restored connection
 * deliberately skips the connect-time chain switch (no popups on page
 * load), the header switcher's switch request can be rejected or
 * silently ignored by an in-app wallet browser, and the chainChanged
 * listener intentionally does not follow wallet-side drift — so a
 * signer could sit on Base Chain while the site showed Robinhood
 * Chain, and a launch went out as an eth_sendTransaction with no
 * chainId, which the wallet then executed on ITS current network
 * against the Robinhood factory address.
 *
 * ensureChainForWrite() closes that hole at the only moment that
 * matters: it reads the wallet's live chainId from the provider,
 * switches when needed (adding the chain from chains.js when the
 * wallet does not know it yet), re-reads the chainId, and only then
 * hands back a signer built on a fresh BrowserProvider. Any mismatch
 * that survives the switch — or a rejected switch — throws, and the
 * caller aborts before anything is submitted. */
async function walletChainIdOn(eip1193) {
  const hex = await eip1193.request({ method: "eth_chainId" });
  return parseInt(hex, 16);
}

function chainGuardError(currentId, wantedId, action) {
  const wanted = getChain(wantedId);
  const current = getChain(currentId);
  const where = current ? current.name : "another network";
  const err = new Error(
    "Your wallet is on " + where + ". Switch to " +
    (wanted ? wanted.name : "the selected network") +
    (action ? " to " + action : " to continue") + "."
  );
  err.padhausClean = true; // user-facing by construction; never remapped
  return err;
}

/* Map any error thrown by a write flow to the text the status line may
 * show. Raw ethers / RPC wording must never reach the user: ethers
 * turns non-standard wallet error objects into strings like "could
 * not coalesce error", which mean nothing to anyone. Clean site errors
 * (guard errors, marked padhausClean, and plain Errors thrown by this
 * codebase, whose messages are written for users) pass through;
 * everything else is mapped by kind. */
function friendlyErrorMessage(e) {
  if (e && e.padhausClean && e.message) return e.message;
  if (isUserRejection(e)) {
    return "You rejected the request in your wallet. Nothing was sent.";
  }
  const message = (e && (e.shortMessage || e.message)) || "";
  if (/could not coalesce/i.test(message)) {
    return "Something went wrong and nothing was sent. Please try again.";
  }
  if (e && (typeof e.code === "string" || e.shortMessage)) {
    // An ethers-shaped error (UNKNOWN_ERROR, CALL_EXCEPTION, ...).
    if (e.code === "INSUFFICIENT_FUNDS") {
      return "Insufficient funds in your wallet for this transaction.";
    }
    if (e.code === "CALL_EXCEPTION") {
      return "The contract rejected this transaction. Nothing was sent.";
    }
    return "Something went wrong and nothing was sent. Please try again.";
  }
  if (extractRpcErrorCode(e) !== undefined) {
    // A raw provider error object reached us unclassified.
    return "Something went wrong and nothing was sent. Please try again.";
  }
  if (e instanceof Error && e.message) return e.message;
  return "Something went wrong and nothing was sent. Please try again.";
}

/* The mismatch that survives every switch/add attempt: the wallet
 * accepted (or silently ignored) the request but its provider still
 * reports the old chain — the Bitget pattern, where the wallet's own
 * network picker shows the new network while eth_chainId disagrees.
 * The message keeps the plain guard sentence and adds the way out:
 * switch inside the wallet and reconnect, because a manual wallet-side
 * switch is the one thing the site cannot do for the user. */
function chainGuardStuckError(currentId, wantedId, action) {
  const err = chainGuardError(currentId, wantedId, action);
  const current = getChain(currentId);
  err.message +=
    " If your wallet stays on " + (current ? current.name : "that network") +
    ", switch the network inside your wallet, then disconnect and reconnect your wallet here.";
  return err;
}

async function ensureChainForWrite(chainId, action) {
  if (!activeEip1193) throw new Error("Connect your wallet first.");
  const wanted = chainId ?? activeChainId;
  let current = await walletChainIdOn(activeEip1193);
  if (current !== wanted) {
    let rejected = false;
    try {
      await ensureWalletChainOn(activeEip1193, wanted);
    } catch (e) {
      // Some wallets throw for a switch that actually happened; the
      // re-read below decides, not the throw.
      rejected = isUserRejection(e);
    }
    current = await walletChainIdOn(activeEip1193).catch(() => current);
    if (current !== wanted && !rejected) {
      // Recovery pass before failing: rebuild the ethers provider
      // from scratch (a fresh provider holds no cached network) and
      // ask it for the chain, then give the wallet a moment to apply
      // an asynchronous switch and read the raw chain once more.
      try {
        const fresh = new ethers.BrowserProvider(activeEip1193);
        const net = await fresh.getNetwork();
        if (Number(net.chainId) === wanted) current = wanted;
      } catch (_) { /* fall through to the delayed raw re-read */ }
      if (current !== wanted) {
        await new Promise((r) => setTimeout(r, 600));
        current = await walletChainIdOn(activeEip1193).catch(() => current);
      }
    }
    if (current !== wanted) {
      throw rejected
        ? chainGuardError(current, wanted, action)
        : chainGuardStuckError(current, wanted, action);
    }
  }
  hideChainMismatchNotice();
  // The chain matches. Building the signer goes through ethers, whose
  // provider layer reports non-standard wallet errors as opaque
  // library strings ("could not coalesce error"); translate any such
  // failure into a clean message here instead of leaking it.
  try {
    const provider = new ethers.BrowserProvider(activeEip1193);
    const signer = await provider.getSigner();
    const account = await signer.getAddress();
    return { provider, signer, account };
  } catch (_) {
    const wantedCfg = getChain(wanted);
    const err = new Error(
      "Your wallet could not get ready on " +
      (wantedCfg ? wantedCfg.name : "the selected network") +
      ". Nothing was sent. Switch networks in your wallet and try again."
    );
    err.padhausClean = true;
    throw err;
  }
}

/* Restore-time mismatch notice. A silently restored connection never
 * triggers a switch request (no wallet popups on page load), but when
 * the revived session — a persisted WalletConnect session pinned to
 * the chain it was paired on, or a browser wallet left on another
 * network — sits on a different chain than the page's selected one,
 * the user is told up front instead of discovering it in a wallet
 * popup at transaction time. This is informational only; the hard
 * enforcement is ensureChainForWrite() at click time. */
function showChainMismatchNotice(walletChainId) {
  hideChainMismatchNotice();
  const el = document.createElement("div");
  el.id = "chainMismatchNotice";
  el.className = "banner error";
  el.style.display = "block";
  el.style.margin = "12px auto";
  const current = getChain(walletChainId);
  el.textContent =
    "Your wallet is connected on " + (current ? current.name : "another network") +
    ", but this page is set to " + getChain().name +
    ". You will be asked to switch networks before any launch, trade or claim, " +
    "and transactions stay blocked until your wallet is on " + getChain().name + ".";
  const host = document.querySelector("main") || document.body;
  host.insertBefore(el, host.firstChild);
}

function hideChainMismatchNotice() {
  const el = document.getElementById("chainMismatchNotice");
  if (el) el.remove();
}

/* Keep the mismatch notice in sync when the wallet's chain moves on
 * its own (the user switching inside the wallet app). The site chain
 * still does not follow the wallet — that stays the header switcher's
 * job — but the notice must not claim a mismatch that no longer
 * exists, nor hide one that just appeared. Accepts the EIP-1193 hex
 * string (injected wallets) or a plain number (WalletConnect). */
function syncChainMismatchNotice(chainIdLike) {
  const id = typeof chainIdLike === "string"
    ? parseInt(chainIdLike, 16)
    : Number(chainIdLike);
  if (!isFinite(id)) return;
  if (id === activeChainId) hideChainMismatchNotice();
  else showChainMismatchNotice(id);
}

/* In-app wallet browsers (Bitget and friends) often switch networks
 * inside the wallet app without firing chainChanged at the page, so a
 * mismatch notice raised at restore time can go stale: the wallet is
 * already on the right network while the banner still claims it is
 * not. Re-read the wallet's live chain whenever the user returns to
 * the page (tab visible again, window focus) and sync the notice to
 * reality. Read-only: this never requests a switch. */
let chainReturnRecheckWired = false;
function wireChainReturnRecheck() {
  if (chainReturnRecheckWired) return;
  chainReturnRecheckWired = true;
  const recheck = async () => {
    if (!activeEip1193) return;
    const id = await walletChainIdOn(activeEip1193).catch(() => null);
    if (id !== null) syncChainMismatchNotice(id);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") recheck();
  });
  window.addEventListener("focus", recheck);
}
document.addEventListener("DOMContentLoaded", wireChainReturnRecheck);

/* ---------- Wallet connections ----------
 * Two ways in, one ethers flow out:
 *  - "injected": a browser wallet extension (MetaMask, Bitget, …) via
 *    window.ethereum.
 *  - "walletconnect": a WalletConnect session (QR code / mobile app
 *    deep links) via @walletconnect/ethereum-provider, lazy-loaded from
 *    CDN — the same integration (and project ID) as pogent.fun.
 * connectWallet() shows a small chooser when both are available and
 * goes straight to WalletConnect when no browser wallet is injected.
 * Both paths end in an ethers BrowserProvider over the EIP-1193
 * provider, pointed at the active chain from chains.js.
 *
 * Persistence: the chosen connection kind is kept in localStorage
 * ("padhaus.walletKind"), and every page load silently restores the
 * connection when the wallet still has a live authorization/session
 * for the site — eth_accounts for an injected wallet (never
 * eth_requestAccounts, so no popup), the provider's own persisted
 * session for WalletConnect. Disconnect forgets the kind again. */

const WC_PROJECT_ID = "5803c6fd6c9a5edce2ba7fc599059206";
const WC_SCRIPT_URL = "https://cdn.jsdelivr.net/npm/@walletconnect/ethereum-provider@2.21.7/dist/index.umd.min.js";
const WALLET_KIND_KEY = "padhaus.walletKind";

let wcProvider = null;        // WalletConnect provider instance (once initialized)
let wcScriptPromise = null;   // lazy CDN script load
let activeEip1193 = null;     // EIP-1193 provider backing the live connection
let activeWalletKind = null;  // "injected" | "walletconnect"
let injectedListenersWired = false;

function saveWalletKind(kind) {
  try {
    if (kind) localStorage.setItem(WALLET_KIND_KEY, kind);
    else localStorage.removeItem(WALLET_KIND_KEY);
  } catch (_) { /* localStorage unavailable */ }
}

function savedWalletKind() {
  try { return localStorage.getItem(WALLET_KIND_KEY); } catch (_) { return null; }
}

function wcCtor() {
  const ns = window["@walletconnect/ethereum-provider"];
  return ns && ns.EthereumProvider ? ns.EthereumProvider : null;
}

function loadWCScript() {
  if (wcCtor()) return Promise.resolve();
  if (wcScriptPromise) return wcScriptPromise;
  wcScriptPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = WC_SCRIPT_URL; s.async = true;
    s.onload = () => { wcCtor() ? resolve() : reject(new Error("WalletConnect failed to load.")); };
    s.onerror = () => reject(new Error("WalletConnect failed to load."));
    document.head.appendChild(s);
  });
  return wcScriptPromise;
}

/* Initialize the WalletConnect provider once. Every chain in the
 * registry is requested up front (the active chain as the primary, the
 * rest as optional) so the header chain switcher can move the session
 * between networks later without a fresh pairing. */
async function getWCProvider() {
  if (wcProvider) return wcProvider;
  await loadWCScript();
  const rpcMap = {};
  for (const id of PADHAUS_CHAIN_ORDER) {
    const cfg = PADHAUS_CHAINS[id];
    if (cfg && cfg.rpcUrl) rpcMap[id] = cfg.rpcUrl;
  }
  const optionalChains = PADHAUS_CHAIN_ORDER.filter((id) => id !== activeChainId);
  wcProvider = await wcCtor().init({
    projectId: WC_PROJECT_ID,
    chains: [activeChainId],
    optionalChains,
    showQrModal: true,
    rpcMap,
    metadata: {
      name: "PadHaus",
      description: "PadHaus — fair-launch launchpad.",
      url: "https://padhaus.fun"
    }
  });
  // Keep the app state in sync with the session: a disconnect (or an
  // accountsChanged with no accounts left) ends the connection, and the
  // pages reset on the "padhaus:disconnected" event — the same end state
  // as a browser wallet going away.
  wcProvider.on("accountsChanged", (accounts) => {
    if (activeWalletKind !== "walletconnect") return;
    if (!accounts || accounts.length === 0) clearActiveWallet(true);
  });
  wcProvider.on("chainChanged", (chainId) => {
    if (activeWalletKind === "walletconnect") syncChainMismatchNotice(chainId);
  });
  wcProvider.on("disconnect", () => {
    if (activeWalletKind === "walletconnect") clearActiveWallet(true);
  });
  return wcProvider;
}

function clearActiveWallet(notify) {
  activeEip1193 = null;
  activeWalletKind = null;
  saveWalletKind(null);
  if (notify) window.dispatchEvent(new CustomEvent("padhaus:disconnected"));
}

/* Disconnect the live connection. A WalletConnect session is closed on
 * the provider itself; an injected browser wallet cannot be disconnected
 * programmatically, so there we just forget the connection locally.
 * Pages reset their UI on the "padhaus:disconnected" event. */
async function disconnectWallet() {
  if (activeWalletKind === "walletconnect" && wcProvider) {
    try { await wcProvider.disconnect(); } catch (_) { /* session already gone */ }
  }
  clearActiveWallet(true);
}

/* The connect chooser: resolves "injected", "walletconnect", or null
 * when the user cancels. Rendered from app.js so every page shares it. */
function chooseConnectMethod() {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "wallet-chooser-overlay";
    overlay.innerHTML =
      '<div class="wallet-chooser" role="dialog" aria-modal="true" aria-label="Connect wallet">' +
        "<h3>Connect wallet</h3>" +
        '<button type="button" class="wallet-choice" data-method="injected">Browser wallet' +
          "<span>MetaMask, Bitget and other wallet extensions</span></button>" +
        '<button type="button" class="wallet-choice" data-method="walletconnect">WalletConnect' +
          "<span>Scan a QR code or open a mobile wallet app</span></button>" +
        '<button type="button" class="wallet-choice-cancel">Cancel</button>' +
      "</div>";
    document.body.appendChild(overlay);
    const close = (value) => { overlay.remove(); resolve(value); };
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(null); });
    overlay.querySelectorAll("[data-method]").forEach((btn) => {
      btn.addEventListener("click", () => close(btn.getAttribute("data-method")));
    });
    overlay.querySelector(".wallet-choice-cancel").addEventListener("click", () => close(null));
  });
}

/* Keep the app in sync with an injected wallet, mirroring the
 * WalletConnect session handlers in getWCProvider(): losing every
 * account ends the connection, switching accounts adopts the new one.
 * Wired once, the first time an injected wallet connects. */
function wireInjectedListeners() {
  if (injectedListenersWired || !window.ethereum || !window.ethereum.on) return;
  injectedListenersWired = true;
  window.ethereum.on("accountsChanged", async (accounts) => {
    if (activeWalletKind !== "injected") return;
    if (!accounts || accounts.length === 0) { clearActiveWallet(true); return; }
    try { await finishConnect(window.ethereum, "injected"); }
    catch (_) { /* the next explicit connect retries */ }
  });
  window.ethereum.on("chainChanged", (hexId) => {
    /* The site chain is chosen in the header switcher, not by the
     * wallet — but the mismatch notice follows the wallet's chain so
     * a manual switch inside the wallet is reflected without a
     * reconnect. The write-time guard re-reads the live chain at
     * click time regardless. */
    if (activeWalletKind === "injected") syncChainMismatchNotice(hexId);
  });
}

/* Shared tail of both connect paths: wrap the EIP-1193 provider in an
 * ethers BrowserProvider and point the wallet at the active chain.
 * A silent restore (opts.restore) skips the chain-switch request, so
 * page loads never trigger a wallet popup; the switch happens on the
 * next explicit connect or chain-sensitive action instead. */
async function finishConnect(eip1193, kind, opts) {
  const provider = new ethers.BrowserProvider(eip1193);
  if (!opts || !opts.restore) {
    const network = await provider.getNetwork();
    if (Number(network.chainId) !== activeChainId) {
      await ensureWalletChainOn(eip1193, activeChainId);
      // Verify the switch actually happened: some in-app wallet
      // browsers resolve the request without switching. A connect that
      // lands on the wrong chain fails loudly here instead of arming
      // the pages with a wrong-network signer. (The write-time guard
      // in ensureChainForWrite still re-checks at click time.)
      const now = await walletChainIdOn(eip1193);
      if (now !== activeChainId) throw chainGuardError(now, activeChainId, "connect");
    }
  } else {
    // Silent restore: read (never request) the revived provider's
    // chain, and warn on the page when it is not the selected one.
    try {
      const restoredChain = await walletChainIdOn(eip1193);
      if (restoredChain !== activeChainId) showChainMismatchNotice(restoredChain);
    } catch (_) { /* a failed read is not fatal; the write guard re-checks at click time */ }
  }
  const signer = await provider.getSigner();
  activeEip1193 = eip1193;
  activeWalletKind = kind;
  saveWalletKind(kind);
  if (kind === "injected") wireInjectedListeners();
  const account = await signer.getAddress();
  window.dispatchEvent(new CustomEvent("padhaus:connected", { detail: { account } }));
  return { provider, signer, account };
}

/* The live connection as { provider, signer, account }, or null when
 * no wallet is connected. Pages use this to adopt a connection they
 * did not start themselves (a silent restore, or the header button on
 * the index page) when "padhaus:connected" fires. */
async function currentWalletConnection() {
  if (!activeEip1193) return null;
  const provider = new ethers.BrowserProvider(activeEip1193);
  const signer = await provider.getSigner();
  const account = await signer.getAddress();
  return { provider, signer, account };
}

/* Silent auto-reconnect on page load, driven by the persisted
 * connection kind. Injected: eth_accounts only reports accounts the
 * wallet has already authorized for this site, so a hit means the
 * user connected here before and no prompt is shown. WalletConnect:
 * initializing the provider restores its own persisted session when
 * one exists; wc.connect() (and its QR modal) is never called here.
 * Any failure is silent — the Connect button still works as before. */
async function restoreWalletConnection() {
  if (activeWalletKind) return;
  const kind = savedWalletKind();
  if (!kind) return;
  try {
    if (kind === "injected") {
      if (!window.ethereum) { saveWalletKind(null); return; }
      const accounts = await window.ethereum.request({ method: "eth_accounts" });
      if (!accounts || accounts.length === 0) { saveWalletKind(null); return; }
      await finishConnect(window.ethereum, "injected", { restore: true });
    } else if (kind === "walletconnect") {
      const wc = await getWCProvider();
      const accounts = wc.accounts || [];
      if (!wc.session || accounts.length === 0) { saveWalletKind(null); return; }
      await finishConnect(wc, "walletconnect", { restore: true });
    }
  } catch (_) { /* silent: leave the persisted kind for the next load */ }
}

async function connectInjectedWallet() {
  if (!window.ethereum) throw new Error("Browser wallet (MetaMask) not found.");
  await window.ethereum.request({ method: "eth_requestAccounts" });
  return finishConnect(window.ethereum, "injected");
}

async function connectWalletConnect() {
  const wc = await getWCProvider();
  await wc.connect(); // opens the QR / mobile-app chooser modal
  return finishConnect(wc, "walletconnect");
}

async function connectWallet() {
  if (!window.ethereum) return connectWalletConnect();
  const method = await chooseConnectMethod();
  if (!method) throw new Error("Connection cancelled.");
  return method === "walletconnect" ? connectWalletConnect() : connectInjectedWallet();
}

function getWriteFactory(signer) {
  const addr = factoryAddress();
  if (!addr) throw new Error("PadHaus has no factory on " + getChain().name + " yet.");
  return new ethers.Contract(addr, FACTORY_ABI, signer);
}

function fmt(wei, decimals = 18, digits = 6) {
  const v = Number(ethers.formatUnits(wei, decimals));
  return v.toLocaleString("en-US", { maximumFractionDigits: digits });
}

/* ---------- USD conversion for volume displays ----------
 * Padhaus is multi-chain: volume accrues in ETH on Robinhood Chain
 * and Base Chain, but in BNB on Binance Smart Chain, so raw native
 * volumes are not comparable across networks. Every VOLUME figure on
 * the site is therefore displayed in USD, converted with the native
 * coin's live USDT price from Binance's public ticker API (no key).
 * Host order matters: data-api.binance.vision is Binance's dedicated
 * public market-data domain and answers with open CORS, while
 * api.binance.com geo-blocks some regions with HTTP 451 (observed
 * 2026-12-06), so the vision domain goes first.
 *
 * Prices are cached in localStorage for USD_CACHE_TTL_MS and shared
 * across pages. The fetch never blocks rendering: pages draw volumes
 * with whatever is known synchronously (a fresh cached price, or the
 * native amount as the honest fallback) and re-render when
 * usdPricesReady() settles. If no fresh price is available — fetch
 * failed, or the coin has no USDT pair — volumes fall back to the
 * native amount with its symbol. A stale or invented USD figure is
 * never shown. Only volumes are converted; token prices, market caps
 * and the per-trade amounts in the trades table stay native. */
const USD_TICKER_HOSTS = ["https://data-api.binance.vision", "https://api.binance.com"];
const USD_SYMBOL_PAIRS = { ETH: "ETHUSDT", BNB: "BNBUSDT" };
const USD_CACHE_KEY = "padhaus.usdPrices.v1";
const USD_CACHE_TTL_MS = 5 * 60 * 1000; // a few minutes; prices re-fetch after this
let usdPriceMem = null;   // { SYMBOL: { price: number, ts: ms } }
let usdFetchPromise = null;

function readUsdCache() {
  if (usdPriceMem) return usdPriceMem;
  try {
    const parsed = JSON.parse(localStorage.getItem(USD_CACHE_KEY) || "null");
    usdPriceMem = (parsed && typeof parsed === "object") ? parsed : {};
  } catch (_) { usdPriceMem = {}; }
  return usdPriceMem;
}

/* Fresh cached USD price for a native symbol ("ETH" / "BNB"), or
 * null when there is no pair or the cached price is past its TTL. */
function usdRateForSymbol(sym) {
  const pair = USD_SYMBOL_PAIRS[sym];
  if (!pair) return null;
  const entry = readUsdCache()[sym];
  if (!entry || !isFinite(entry.price) || entry.price <= 0) return null;
  if (Date.now() - entry.ts > USD_CACHE_TTL_MS) return null;
  return entry.price;
}

/* USD price of a chain's native coin, or null when the chain is
 * unknown or its coin has no tracked USDT pair. */
function usdRateForChain(chainId) {
  const cfg = getChain(chainId);
  if (!cfg) return null;
  return usdRateForSymbol(cfg.nativeSymbol);
}

async function fetchUsdTicker(pair) {
  for (const host of USD_TICKER_HOSTS) {
    try {
      const res = await fetch(host + "/api/v3/ticker/price?symbol=" + pair);
      if (!res.ok) continue;
      const body = await res.json();
      const price = Number(body && body.price);
      if (isFinite(price) && price > 0) return price;
    } catch (_) { /* try the next host */ }
  }
  return null;
}

/* Starts (once) the background refresh of any missing or stale
 * prices and resolves with the cache either way — it never rejects,
 * so callers can simply re-render when it settles. Also dispatches a
 * "padhaus:usd" window event for pages that prefer listening. */
function usdPricesReady() {
  if (!usdFetchPromise) {
    usdFetchPromise = (async () => {
      const cache = readUsdCache();
      const jobs = [];
      for (const sym of Object.keys(USD_SYMBOL_PAIRS)) {
        if (usdRateForSymbol(sym)) continue; // fresh enough already
        jobs.push(fetchUsdTicker(USD_SYMBOL_PAIRS[sym]).then((price) => {
          if (price) cache[sym] = { price, ts: Date.now() };
        }));
      }
      if (jobs.length) {
        await Promise.all(jobs);
        try { localStorage.setItem(USD_CACHE_KEY, JSON.stringify(cache)); } catch (_) { /* storage unavailable */ }
      }
      try { window.dispatchEvent(new Event("padhaus:usd")); } catch (_) { /* non-browser context */ }
      return cache;
    })();
  }
  return usdFetchPromise;
}

/* "$1.23K" style formatting for an already-converted USD amount. */
function fmtUsd(v) {
  if (v === null || v === undefined || !isFinite(v) || v < 0) return "—";
  if (v === 0) return "$0";
  const compact = (x, suffix) => "$" + x.toLocaleString("en-US",
    { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + suffix;
  if (v >= 1e9) return compact(v / 1e9, "B");
  if (v >= 1e6) return compact(v / 1e6, "M");
  if (v >= 1e3) return compact(v / 1e3, "K");
  if (v >= 1) return "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

/* A volume (wei of the chain's native coin) as display text: USD
 * when a fresh price is known, the native amount + symbol otherwise. */
function fmtVolume(volumeWei, chainId) {
  const cfg = getChain(chainId);
  const rate = usdRateForChain(chainId);
  if (rate) return fmtUsd(Number(ethers.formatUnits(volumeWei, 18)) * rate);
  return fmt(volumeWei) + " " + (cfg ? cfg.nativeSymbol : "");
}

/* Sort key for volumes: the USD value when a price is known, so
 * ordering stays correct across chains whose native coins differ;
 * the native amount when it is not (same-chain order is unaffected,
 * since one rate applies to the whole group). */
function volumeSortKey(volumeWei, chainId) {
  const native = Number(ethers.formatUnits(volumeWei, 18));
  const rate = usdRateForChain(chainId);
  return rate ? native * rate : native;
}

/* Warm the price cache on every page; displays that need prices call
 * usdPricesReady() themselves and re-render when it settles. */
if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { usdPricesReady(); });
  } else {
    usdPricesReady();
  }
}

function banner(el, msg, isError = false) {
  if (!el) return;
  el.textContent = msg;
  el.style.display = "block";
  el.className = isError ? "banner error" : "banner";
}

/* Buttons stay live on every network (owner's call, 2026-11-23 22:07
 * WIB: "nyalain aja" — wallet connect works everywhere; a launch or
 * trade attempt on a network without a factory stops at click time
 * via the guard in connectAndGetFactory). Always returns false. */
function deploymentNotice(el) {
  return false;
}

/* ---------- Network switcher (header) ---------- */

function chainBadgeText() {
  return getChain().name;
}

async function onChainSelected(newChainId) {
  try { localStorage.setItem("padhaus.chainId", String(newChainId)); } catch (_) { /* ignore */ }
  // If a wallet is already connected, ask it to switch networks too.
  if (activeWalletKind === "walletconnect" && wcProvider) {
    try { await ensureWalletChainOn(wcProvider, newChainId); }
    catch (_) { /* a silent wallet rejection is not fatal; connectWallet() will retry the request */ }
  } else if (window.ethereum) {
    try {
      const accounts = await window.ethereum.request({ method: "eth_accounts" });
      if (accounts && accounts.length > 0) await ensureWalletChain(newChainId);
    } catch (_) { /* a silent wallet rejection is not fatal; connectWallet() will retry the request */ }
  }
  // Rebuild the page from the new chain's configuration. The token page is
  // chain-specific (a token address means nothing across chains), so from
  // there, route to the target chain's token list instead.
  const onTokenPage = location.pathname.endsWith("token.html");
  const target = new URL(onTokenPage ? "index.html" : location.pathname, location.href);
  target.search = "?chain=" + newChainId;
  location.href = target.toString();
}

function padhausTheme() {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function applyChainAccent() {
  const cfg0 = getChain();
  if (!cfg0 || !cfg0.accent) return;
  const acc = padhausTheme() === "light" && cfg0.accentLight ? cfg0.accentLight : cfg0.accent;
  document.documentElement.style.setProperty("--accent", acc);
  if (cfg0.accentText) document.documentElement.style.setProperty("--accent-text", cfg0.accentText);
}

function initThemeUI() {
  const btn = document.getElementById("themeToggle");
  if (!btn) return;
  const paint = () => { btn.textContent = padhausTheme() === "light" ? "\u2600" : "\u263E"; };
  paint();
  btn.onclick = () => {
    const next = padhausTheme() === "light" ? "dark" : "light";
    if (next === "light") document.documentElement.dataset.theme = "light";
    else delete document.documentElement.dataset.theme;
    try { localStorage.setItem("padhaus.theme", next); } catch (_) { /* ignore */ }
    paint();
    applyChainAccent();
  };
}

function shortWalletAddress(account) {
  return account ? account.slice(0, 6) + "\u2026" + account.slice(-4) : "";
}

function paintHeaderWallet(account) {
  document.querySelectorAll("#connect, #headerConnect").forEach((btn) => {
    btn.textContent = account ? shortWalletAddress(account) : "Connect Wallet";
    btn.title = account || "Connect wallet";
  });
}

/* Pons-style wallet control in the top right header. Pages that already
 * have their own connect/disconnect buttons keep them, with all of their
 * page-specific handlers and state, and those exact elements are moved
 * into the header. Pages without one get a shared header control. */
function initHeaderWallet() {
  const right = document.querySelector(".header-right");
  if (!right) return;
  const connect = document.getElementById("connect");
  const disconnect = document.getElementById("disconnect");
  if (connect) {
    connect.classList.add("header-wallet-btn");
    connect.classList.remove("secondary");
    right.appendChild(connect);
    if (disconnect) {
      disconnect.classList.add("header-wallet-btn", "header-wallet-disconnect");
      right.appendChild(disconnect);
    }
  } else if (!document.getElementById("headerConnect")) {
    const headerConnect = document.createElement("button");
    headerConnect.id = "headerConnect";
    headerConnect.type = "button";
    headerConnect.className = "header-wallet-btn";
    headerConnect.textContent = "Connect Wallet";
    headerConnect.onclick = async () => {
      try { await connectWallet(); }
      catch (e) {
        headerConnect.textContent = "Connect failed";
        headerConnect.title = e.message || "Connection failed";
        setTimeout(() => paintHeaderWallet(null), 2500);
      }
    };
    const headerDisconnect = document.createElement("button");
    headerDisconnect.id = "headerDisconnect";
    headerDisconnect.type = "button";
    headerDisconnect.className = "header-wallet-btn header-wallet-disconnect secondary";
    headerDisconnect.textContent = "Disconnect";
    headerDisconnect.style.display = "none";
    headerDisconnect.onclick = async () => { await disconnectWallet(); };
    right.appendChild(headerConnect);
    right.appendChild(headerDisconnect);
  }
  paintHeaderWallet(null);
}

function initChainUI() {
  applyChainAccent();
  initThemeUI();
  initHeaderWallet();
  const select = document.getElementById("chainSwitcher");
  if (select) {
    select.innerHTML = "";
    for (const id of PADHAUS_CHAIN_ORDER) {
      const cfg = PADHAUS_CHAINS[id];
      if (!cfg) continue;
      const opt = document.createElement("option");
      opt.value = String(id);
      opt.textContent = cfg.name;
      select.appendChild(opt);
    }
    // Every registered chain is in PADHAUS_CHAIN_ORDER and
    // resolveInitialChainId() falls back to the default chain for
    // unknown ids, so the active chain always has a matching option
    // and the switcher can never render empty.
    select.value = String(activeChainId);
    select.onchange = () => { onChainSelected(Number(select.value)); };
  }
  const badgeText = chainBadgeText();
  document.querySelectorAll(".chain-badge").forEach((el) => { el.textContent = badgeText; });
  document.querySelectorAll("[data-chain-name]").forEach((el) => { el.textContent = getChain().name; });
  document.querySelectorAll("[data-native-symbol]").forEach((el) => { el.textContent = nativeSymbol(); });
  document.querySelectorAll("[data-chain-hero]").forEach((el) => {
    el.textContent = getChain().name;
  });
}

document.addEventListener("DOMContentLoaded", initChainUI);
/* Registered after initChainUI so the header wallet controls exist
 * before a restored connection paints them via "padhaus:connected". */
document.addEventListener("DOMContentLoaded", () => { restoreWalletConnection(); });

/* ---------- Small helpers ---------- */

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function timeAgo(tsSeconds) {
  if (!tsSeconds) return "—";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - tsSeconds);
  if (diff < 60) return "just now";
  if (diff < 3600) return Math.floor(diff / 60) + "m ago";
  if (diff < 86400) return Math.floor(diff / 3600) + "h ago";
  return Math.floor(diff / 86400) + "d ago";
}

/* ---------- Token metadata (IPFS) ---------- */

const IPFS_GATEWAY = "https://ipfs.io/ipfs/";
const tokenMetadataCache = new Map(); // token address (lowercase) -> Promise<meta|null>

function ipfsToHttp(uri) {
  if (!uri) return null;
  const u = String(uri).trim();
  if (u.startsWith("ipfs://")) return IPFS_GATEWAY + u.slice("ipfs://".length);
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  return null;
}

/* A metadata field that must be a plain web link (project website / X /
 * Telegram): only http(s) URLs are accepted, anything else (including
 * javascript: or data: values planted in third-party metadata) is dropped
 * so it can never reach an href. Returns null for absent/invalid values. */
function metaHttpUrl(value) {
  if (typeof value !== "string") return null;
  const u = value.trim();
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  return null;
}

/* Resolve a token's metadataURI to
 * { name, symbol, description, image, website, twitter, telegram }.
 * ipfs:// URIs are fetched through the public gateway; https:// URIs are
 * fetched directly. Returns null on any failure — callers fall back to the
 * on-chain name/symbol and a letter placeholder. Results (including
 * failures) are cached per token address for the page lifetime, so a slow
 * or dead metadata URI can never break or block rendering. */
function resolveTokenMetadata(tokenAddr, metadataURI) {
  // Keyed by address + URI: the same address on another chain is a
  // different token, but its metadata is fully determined by the URI.
  const key = String(tokenAddr).toLowerCase() + "|" + String(metadataURI || "");
  if (tokenMetadataCache.has(key)) return tokenMetadataCache.get(key);
  const promise = (async () => {
    const url = ipfsToHttp(metadataURI);
    if (!url) return null;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || typeof data !== "object") return null;
      return {
        name: typeof data.name === "string" ? data.name : null,
        symbol: typeof data.symbol === "string" ? data.symbol : null,
        description: typeof data.description === "string" ? data.description : null,
        image: ipfsToHttp(data.image),
        website: metaHttpUrl(data.website) || metaHttpUrl(data.external_url),
        twitter: metaHttpUrl(data.twitter),
        telegram: metaHttpUrl(data.telegram)
      };
    } catch (_) { return null; }
  })();
  tokenMetadataCache.set(key, promise);
  return promise;
}

/* Placeholder logo: a disc with the token symbol's first letter. */
function tokenLogoPlaceholderHtml(symbol) {
  const letter = (String(symbol || "?").trim().charAt(0) || "?").toUpperCase();
  return '<span class="token-logo token-logo-placeholder">' + esc(letter) + "</span>";
}

/* Project links from resolved metadata, as [{ label, url }] in display
 * order. Empty when the metadata carries no usable links. */
function tokenLinks(meta) {
  if (!meta) return [];
  const links = [];
  if (meta.website) links.push({ label: "Website", url: meta.website });
  if (meta.twitter) links.push({ label: "X", url: meta.twitter });
  if (meta.telegram) links.push({ label: "Telegram", url: meta.telegram });
  return links;
}

/* The links as one labeled, external-link row ("" when there are none),
 * shared by the token page and the homepage cards. */
function tokenLinksHtml(meta) {
  const links = tokenLinks(meta);
  if (!links.length) return "";
  return '<span class="token-links">' + links.map((l) =>
    '<a href="' + esc(l.url) + '" target="_blank" rel="noopener">' + l.label + "</a>"
  ).join(" · ") + "</span>";
}

/* ---------- Token image upload (relay) ----------
 * The front end never talks to Pinata directly (that would expose the
 * API key). Instead it POSTs files to a tiny serverless relay (see the
 * upload-relay/ folder in the project root) which pins them to IPFS and
 * returns { cid }. Set PADHAUS_UPLOAD_ENDPOINT to the deployed relay URL
 * including the /api/pin path, e.g.
 *   "https://padhaus-upload.vercel.app/api/pin"
 * While it is empty, image upload is disabled in the launch form and
 * launching without an image works exactly as before. */
const PADHAUS_UPLOAD_ENDPOINT = "https://pogent-upload.vercel.app/api/pin";

function uploadConfigured() { return !!PADHAUS_UPLOAD_ENDPOINT; }

/* POSTs one file (File or Blob) to the relay and resolves with its IPFS
 * CID. Throws an Error with a user-readable message on any failure. */
async function uploadFileToRelay(file, filename) {
  if (!uploadConfigured()) throw new Error("Image upload is not configured yet.");
  const form = new FormData();
  form.append("file", file, filename || file.name || "upload");
  let res;
  try {
    res = await fetch(PADHAUS_UPLOAD_ENDPOINT, { method: "POST", body: form });
  } catch (_) {
    throw new Error("Could not reach the upload service. Launch aborted — please try again.");
  }
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON error body */ }
  if (!res.ok || !data || !data.cid) {
    throw new Error((data && data.error) || ("Upload failed (HTTP " + res.status + "). Launch aborted."));
  }
  return data.cid;
}

/* ---------- Launch-form link normalization ----------
 * The Website / X / Telegram fields accept full URLs; X and Telegram
 * also accept bare handles ("name" or "@name"). Each helper returns ""
 * for empty input, the normalized https:// URL on success, and throws an
 * Error with a user-readable message on invalid input — the launch form
 * treats a throw as "abort the submit", exactly like an upload failure. */

function normalizeWebsiteUrl(value) {
  const v = String(value || "").trim();
  if (!v) return "";
  let parsed;
  try {
    // A bare domain ("example.com") is read as https://example.com.
    parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(v) ? v : "https://" + v);
  } catch (_) {
    throw new Error("Website must be a valid http(s) URL, e.g. https://example.com.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Website must be a valid http(s) URL, e.g. https://example.com.");
  }
  return parsed.href;
}

/* Extracts the handle from an x.com / twitter.com URL, or null when the
 * value is not a URL on one of those hosts. */
function handleFromSocialUrl(v, hosts) {
  if (!/^https?:\/\//i.test(v)) return null;
  let parsed;
  try { parsed = new URL(v); } catch (_) { return null; }
  if (!hosts.includes(parsed.hostname.toLowerCase())) return null;
  const segment = parsed.pathname.split("/").filter(Boolean)[0] || "";
  return decodeURIComponent(segment);
}

function normalizeXUrl(value) {
  const v = String(value || "").trim();
  if (!v) return "";
  const fromUrl = handleFromSocialUrl(v, ["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]);
  const handle = (fromUrl !== null ? fromUrl : v).replace(/^@+/, "").replace(/\/+$/, "");
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) {
    throw new Error("X (Twitter) must be a handle like @name or a URL like https://x.com/name.");
  }
  return "https://x.com/" + handle;
}

function normalizeTelegramUrl(value) {
  const v = String(value || "").trim();
  if (!v) return "";
  if (/^https?:\/\//i.test(v)) {
    let parsed;
    try { parsed = new URL(v); } catch (_) { parsed = null; }
    if (parsed && ["t.me", "www.t.me", "telegram.me", "www.telegram.me"].includes(parsed.hostname.toLowerCase())) {
      const segment = parsed.pathname.split("/").filter(Boolean)[0] || "";
      // Public invite links (t.me/+… and t.me/joinchat/…) have no handle;
      // they are already full URLs, so keep them as entered.
      if (segment.startsWith("+") || segment.toLowerCase() === "joinchat") return parsed.href;
      const handle = decodeURIComponent(segment).replace(/^@+/, "");
      if (!/^[A-Za-z0-9_]{5,32}$/.test(handle)) {
        throw new Error("Telegram must be a handle like @name or a URL like https://t.me/name.");
      }
      return "https://t.me/" + handle;
    }
    throw new Error("Telegram must be a handle like @name or a URL like https://t.me/name.");
  }
  const handle = v.replace(/^@+/, "").replace(/\/+$/, "");
  if (!/^[A-Za-z0-9_]{5,32}$/.test(handle)) {
    throw new Error("Telegram must be a handle like @name or a URL like https://t.me/name.");
  }
  return "https://t.me/" + handle;
}

/* Builds the launch metadata JSON from whichever optional inputs are
 * present (image, description, website, twitter, telegram), uploads the
 * image first when one is chosen, then uploads the JSON itself, and
 * returns the metadata's ipfs:// URI for createToken. Links are
 * validated/normalized before anything is uploaded, so an invalid entry
 * aborts the launch without wasting an upload. Empty fields are omitted
 * from the JSON. Throws on any failure — the caller must abort the
 * launch rather than submit a broken URI. Shape:
 * { name, symbol, description?, image?, website?, external_url?,
 *   twitter?, telegram? } — external_url mirrors website, following the
 * common NFT-metadata convention. */
async function buildMetadataURI({ name, symbol, description, imageFile, website, twitter, telegram }) {
  const site = normalizeWebsiteUrl(website);
  const xUrl = normalizeXUrl(twitter);
  const tgUrl = normalizeTelegramUrl(telegram);
  const metadata = { name, symbol };
  if (description) metadata.description = description;
  if (imageFile) {
    const imageCid = await uploadFileToRelay(imageFile);
    metadata.image = "ipfs://" + imageCid;
  }
  if (site) { metadata.website = site; metadata.external_url = site; }
  if (xUrl) metadata.twitter = xUrl;
  if (tgUrl) metadata.telegram = tgUrl;
  const blob = new Blob([JSON.stringify(metadata)], { type: "application/json" });
  const metadataCid = await uploadFileToRelay(blob, "metadata.json");
  return "ipfs://" + metadataCid;
}

/* Backwards-compatible alias: the image-only entry point. */
async function buildImageMetadataURI(args) {
  return buildMetadataURI(args);
}

/* ---------- Discovery: factory event scanning ----------
 * Scans TokenCreated / Buy / Sell logs from the active chain's RPC in
 * 2000-block chunks, starting at the factory deployment block when it is
 * known (the deploy tx recorded in the deployment file), otherwise the
 * most recent FALLBACK_SCAN_BLOCKS blocks. Per token it aggregates:
 * creation block/time, lifetime native volume (Buy: quoteInNet + fee,
 * i.e. the gross native amount paid in; Sell: quoteOutGross), trade
 * count, and last activity block/time. Aggregates are cached in
 * localStorage keyed by chainId + factory address, so repeat visits only
 * scan blocks added since the last visit. Any failure keeps whatever was
 * scanned so far and the UI simply keeps showing "—" for the missing
 * fields — the token list itself never waits on this scan. */

const SCAN_CHUNK_BLOCKS = 2000;
const FALLBACK_SCAN_BLOCKS = 100000;

function scanCacheKeyFor(chainId) {
  return "padhaus.scan.v1." + chainId + "." + (factoryAddressFor(chainId) || "").toLowerCase();
}

function loadScanCacheFor(chainId) {
  try {
    const raw = localStorage.getItem(scanCacheKeyFor(chainId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.lastBlock !== "number" || !parsed.tokens) return null;
    return parsed;
  } catch (_) { return null; }
}

function saveScanCacheFor(chainId, cache) {
  try { localStorage.setItem(scanCacheKeyFor(chainId), JSON.stringify(cache)); } catch (_) { /* storage full or unavailable */ }
}

async function resolveScanStartBlockFor(provider, chainId, latest) {
  return Math.max(0, latest - FALLBACK_SCAN_BLOCKS);
}

/* Runs the scan for one chain and calls onUpdate(cache) once at the end
 * (or with the cached data immediately when there is nothing new). */
async function scanFactoryEventsFor(chainId, onUpdate) {
  const provider = getReadProviderFor(chainId);
  const fAddr = factoryAddressFor(chainId);
  if (!provider || !fAddr) return null;
  const iface = new ethers.Interface(FACTORY_ABI);
  const topics = [[
    iface.getEvent("TokenCreated").topicHash,
    iface.getEvent("Buy").topicHash,
    iface.getEvent("Sell").topicHash
  ]];
  const latest = await provider.getBlockNumber();
  let cache = loadScanCacheFor(chainId);
  if (!cache) {
    const startBlock = await resolveScanStartBlockFor(provider, chainId, latest);
    cache = { startBlock, lastBlock: startBlock - 1, tokens: {}, blockTimes: {} };
  }
  for (let from = cache.lastBlock + 1; from <= latest; from += SCAN_CHUNK_BLOCKS) {
    const to = Math.min(from + SCAN_CHUNK_BLOCKS - 1, latest);
    let logs;
    try {
      logs = await provider.getLogs({ address: fAddr, topics, fromBlock: from, toBlock: to });
    } catch (_) {
      break; // keep the last good chunk boundary in the cache
    }
    for (const log of logs) {
      let parsed;
      try { parsed = iface.parseLog({ topics: log.topics, data: log.data }); } catch (_) { continue; }
      if (!parsed) continue;
      const tokenKey = String(parsed.args.token).toLowerCase();
      const agg = cache.tokens[tokenKey] || (cache.tokens[tokenKey] = {
        createdBlock: null, createdAt: null, volumeWei: "0", trades: 0, lastBlock: null, lastAt: null, creator: null
      });
      if (parsed.name === "TokenCreated") {
        if (agg.createdBlock === null || log.blockNumber < agg.createdBlock) agg.createdBlock = log.blockNumber;
        if (parsed.args.creator) agg.creator = String(parsed.args.creator).toLowerCase();
      } else if (parsed.name === "Buy" || parsed.name === "Sell") {
        const amount = parsed.name === "Buy"
          ? parsed.args.quoteInNet + parsed.args.fee
          : parsed.args.quoteOutGross;
        agg.volumeWei = (BigInt(agg.volumeWei) + amount).toString();
        agg.trades += 1;
        if (agg.lastBlock === null || log.blockNumber > agg.lastBlock) agg.lastBlock = log.blockNumber;
      }
    }
    cache.lastBlock = to;
    saveScanCacheFor(chainId, cache);
  }
  // Resolve timestamps for the creation / last-activity blocks we track.
  const needBlocks = new Set();
  for (const agg of Object.values(cache.tokens)) {
    if (agg.createdBlock !== null && agg.createdAt === null) needBlocks.add(agg.createdBlock);
    if (agg.lastBlock !== null && agg.lastAt === null) needBlocks.add(agg.lastBlock);
  }
  for (const bn of needBlocks) {
    if (cache.blockTimes[bn] === undefined) {
      try {
        const block = await provider.getBlock(bn);
        if (block) cache.blockTimes[bn] = block.timestamp;
      } catch (_) { /* leave unresolved; the UI shows "—" */ }
    }
  }
  for (const agg of Object.values(cache.tokens)) {
    if (agg.createdBlock !== null && cache.blockTimes[agg.createdBlock]) agg.createdAt = cache.blockTimes[agg.createdBlock];
    if (agg.lastBlock !== null && cache.blockTimes[agg.lastBlock]) agg.lastAt = cache.blockTimes[agg.lastBlock];
  }
  saveScanCacheFor(chainId, cache);
  if (onUpdate) onUpdate(cache);
  return cache;
}

/* Scan for the currently active chain (single-chain pages). */
async function scanFactoryEvents(onUpdate) {
  return scanFactoryEventsFor(activeChainId, onUpdate);
}

/* ---------- Deployer profiles ----------
 * Optional public profiles keyed by wallet address (the same profile
 * on every chain). They live behind a small API on the same relay as
 * the image uploads; saving requires an EIP-191 personal_sign signature
 * from the profile's own wallet, verified server-side. Everything here
 * degrades gracefully: when the API is unreachable or a wallet has no
 * profile, the UI falls back to the bare address, exactly as before.
 * Lookups are batched and cached in localStorage (5 minutes), mirroring
 * the token scan cache, so profile checks never block rendering. */
const PADHAUS_PROFILE_API = "https://pogent-upload.vercel.app/api/profile";
const PROFILE_CACHE_KEY = "padhaus.profiles.v1";
const PROFILE_CACHE_TTL_MS = 5 * 60 * 1000;

function shortAddress(addr) {
  const a = String(addr || "");
  return a.length > 12 ? a.slice(0, 6) + "…" + a.slice(-4) : a;
}

/* The exact text the wallet signs for a profile save. The relay
 * (api/profile.js) rebuilds the identical string from the submitted
 * fields and recovers the signer from it — any change here must be
 * mirrored there. */
function buildProfileMessage(f) {
  return [
    "PadHaus profile update",
    "",
    "Address: " + f.address,
    "Username: " + f.username,
    "Display name: " + (f.displayName || ""),
    "Bio: " + (f.bio || ""),
    "X: " + (f.xHandle || ""),
    "Avatar: " + (f.avatar || ""),
    "Cover: " + (f.cover || ""),
    "Timestamp: " + f.timestamp
  ].join("\n");
}

function loadProfileCache() {
  try { return JSON.parse(localStorage.getItem(PROFILE_CACHE_KEY)) || {}; }
  catch (_) { return {}; }
}

function saveProfileCache(cache) {
  try { localStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(cache)); } catch (_) { /* storage full or unavailable */ }
}

async function fetchJsonWithTimeout(url, options, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 6000);
  try {
    return await fetch(url, { ...(options || {}), signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/* Batch-resolves profiles for a list of addresses. Resolves with a Map
 * of lowercase address -> profile object or null. Never rejects. */
async function fetchProfiles(addresses) {
  const result = new Map();
  const wanted = [...new Set((addresses || []).filter(Boolean).map((a) => String(a).toLowerCase()))];
  const cache = loadProfileCache();
  const now = Date.now();
  const misses = [];
  for (const addr of wanted) {
    const hit = cache[addr];
    if (hit && now - hit.t < PROFILE_CACHE_TTL_MS) result.set(addr, hit.p);
    else misses.push(addr);
  }
  if (misses.length) {
    try {
      const res = await fetchJsonWithTimeout(PADHAUS_PROFILE_API + "?addresses=" + misses.join(","));
      if (res.ok) {
        const data = await res.json();
        for (const addr of misses) {
          const p = (data && data.profiles && data.profiles[addr]) || null;
          result.set(addr, p);
          cache[addr] = { p, t: now };
        }
      } else {
        for (const addr of misses) result.set(addr, null);
      }
    } catch (_) {
      for (const addr of misses) result.set(addr, null);
    }
    saveProfileCache(cache);
  }
  return result;
}

/* Fresh single-profile lookups for the profile page (no cache).
 * Returns { profile, serviceDown }: serviceDown means the API could
 * not be reached or is not configured yet, as opposed to "this wallet
 * simply has no profile". */
async function fetchProfileByAddress(address) {
  try {
    const res = await fetchJsonWithTimeout(PADHAUS_PROFILE_API + "?address=" + encodeURIComponent(address));
    if (res.status === 404) return { profile: null, serviceDown: false };
    if (!res.ok) return { profile: null, serviceDown: true };
    const data = await res.json();
    return { profile: (data && data.profile) || null, serviceDown: false };
  } catch (_) {
    return { profile: null, serviceDown: true };
  }
}

async function fetchProfileByUsername(username) {
  try {
    const res = await fetchJsonWithTimeout(PADHAUS_PROFILE_API + "?username=" + encodeURIComponent(username));
    if (res.status === 404) return { profile: null, serviceDown: false };
    if (!res.ok) return { profile: null, serviceDown: true };
    const data = await res.json();
    return { profile: (data && data.profile) || null, serviceDown: false };
  } catch (_) {
    return { profile: null, serviceDown: true };
  }
}

/* Signs the profile fields with the connected wallet and saves them
 * through the API. Resolves with the stored profile; throws an Error
 * carrying the server's message on failure. */
async function saveProfileViaApi(signer, fields) {
  const signature = await signer.signMessage(buildProfileMessage(fields));
  const res = await fetchJsonWithTimeout(PADHAUS_PROFILE_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...fields, signature })
  }, 15000);
  let data = null;
  try { data = await res.json(); } catch (_) { /* non-JSON error body */ }
  if (!res.ok || !data || !data.profile) {
    throw new Error((data && data.error) || ("Saving the profile failed (HTTP " + res.status + ")."));
  }
  const cache = loadProfileCache();
  cache[String(fields.address).toLowerCase()] = { p: data.profile, t: Date.now() };
  saveProfileCache(cache);
  return data.profile;
}

/* A compact linked identity for a token creator: avatar + name, or ""
 * when the wallet has no profile (callers then show the address). */
function profileChipHtml(address, profile) {
  if (!profile) return "";
  const label = profile.displayName || ("@" + profile.username);
  const avatar = ipfsToHttp(profile.avatar);
  const img = avatar
    ? '<img class="creator-avatar" src="' + esc(avatar) + '" alt="" loading="lazy">'
    : '<span class="creator-avatar creator-avatar-letter">' + esc((profile.username || "?").charAt(0).toUpperCase()) + "</span>";
  return '<a class="creator-chip" href="profile.html?a=' + esc(profile.address || address) + '">' + img +
    "<span>" + esc(label) + ' <span class="muted">@' + esc(profile.username) + "</span></span></a>";
}

/* Header "Profile" link: hidden until a wallet connects on any page,
 * then points at the connected wallet's own profile. */
function refreshProfileNav(account) {
  document.querySelectorAll("#profileNavLink").forEach((el) => {
    if (account) {
      el.style.display = "";
      el.href = "profile.html?a=" + account;
    } else {
      el.style.display = "none";
    }
  });
}
window.addEventListener("padhaus:connected", (e) => refreshProfileNav(e.detail && e.detail.account));
window.addEventListener("padhaus:disconnected", () => refreshProfileNav(null));
window.addEventListener("padhaus:connected", (e) => {
  paintHeaderWallet(e.detail && e.detail.account);
  const headerDisconnect = document.getElementById("headerDisconnect");
  if (headerDisconnect) headerDisconnect.style.display = "";
});
window.addEventListener("padhaus:disconnected", () => {
  paintHeaderWallet(null);
  const headerDisconnect = document.getElementById("headerDisconnect");
  if (headerDisconnect) headerDisconnect.style.display = "none";
});

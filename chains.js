/* Padhaus — network registry (multi-chain).
 *
 * The SINGLE source of truth for the front end's networks. Every page
 * (index / launch / token) reads from here via app.js — no chain ID, RPC,
 * or factory address is hardcoded in the pages anymore.
 *
 * Adding a new EVM chain = add one entry to PADHAUS_CHAINS (+ its display
 * order in PADHAUS_CHAIN_ORDER). Entry format:
 *
 *   chainId        number        EVM network ID.
 *   name           string        Display name (dropdown, badge, wallet).
 *   rpcUrl         string|null   Public RPC for on-chain reads.
 *                                null = no public RPC available yet.
 *   factoryAddress string|null   LaunchpadFactory address on this chain.
 *                                null = NOT deployed yet: the UI marks it
 *                                "not deployed yet" and disables all write
 *                                actions (launch / buy / sell).
 *   stakingAddress string|null   PhausStaking address on this chain.
 *                                null = staking is not live on this chain
 *                                yet: the stake page shows a clean
 *                                "not live yet" state.
 *   stakingTokenAddress string|null
 *                                The token staked on this chain (the real
 *                                $PHAUS on mainnet later; a mock token on
 *                                testnet).
 *   nativeSymbol   string        Native coin symbol (ETH, BNB, tBNB, …).
 *   nativeName     string        Native coin name (for wallet_addEthereumChain).
 *   explorerUrl    string|null   Block explorer (null if not yet verified).
 *   testnet        boolean       true = test network (not real money).
 *   accent         string        Brand accent for this chain: app.js sets
 *                                it as the --accent CSS variable while the
 *                                chain is active (Robinhood lime, BSC gold,
 *                                Base blue). Ahmad's idea, 2026-12-05.
 *   accentText     string        Foreground color on accent surfaces.
 *   accentLight    string        Accent shade used in light theme (the
 *                                bright dark-theme accent is unreadable
 *                                as text on white).
 *
 * Per-chain deploy presets (curve parameters, router, deployer key) live
 * in the chains/ folder at the project root — see chains/README.md.
 */
const PADHAUS_CHAINS = {
  // Testnet sandbox. NOT in PADHAUS_CHAIN_ORDER, so it never appears in
  // the network switcher or the homepage groups (Ahmad's order 2026-12-05:
  // mainnet-only presentation for the public intro). Still reachable via
  // ?chain=97 links for deployers who want a free trial launch first.
  // Factory address = the LIVE deployment in deployment-testnet.json; app.js
  // still reads that file and uses its address as an override for this chain
  // when the file's chainId matches, so a testnet redeploy needs no edit here.
  97: {
    chainId: 97,
    accent: "#f0b90b",
    accentLight: "#a87b05",
    accentText: "#111111",
    name: "Binance Smart Chain Testnet",
    rpcUrl: "https://data-seed-prebsc-1-s1.binance.org:8545",
    factoryAddress: "0xc02FbE0BEBdD351EC5bb0d72921F7c6C62af454B",
    stakingAddress: "0x8ff0Fe150384e2D4de168195be21A339820fd9D6",
    stakingTokenAddress: "0xa035506320833493D85bAE3B5AAa4620a44E51B2",
    nativeSymbol: "tBNB",
    nativeName: "Test BNB",
    explorerUrl: "https://testnet.bscscan.com",
    testnet: true
  },
  // OFFICIAL factory deployed 2026-11-25 from the official deployer wallet
  // (see deployment-robinhood-chain.json). Registered here on Ahmad's order
  // 2026-11-25 01:30 WIB but NOT published yet — this file only goes live
  // when the site repo is synced + pushed, which waits for his go.
  4663: {
    chainId: 4663,
    accent: "#98ee54",
    accentLight: "#4d9f0c",
    accentText: "#111111",
    name: "Robinhood Chain",
    rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
    factoryAddress: "0x54F804803C71aDA30e32c72EFEd0D52109004752",
    stakingAddress: null,
    stakingTokenAddress: null,
    nativeSymbol: "ETH",
    nativeName: "Ether",
    explorerUrl: "https://robinhoodchain.blockscout.com",
    testnet: false
  },
  // Preset — not deployed yet (factoryAddress null).
  56: {
    chainId: 56,
    accent: "#f0b90b",
    accentLight: "#a87b05",
    accentText: "#111111",
    name: "Binance Smart Chain",
    rpcUrl: "https://bsc-dataseed.bnbchain.org",
    factoryAddress: null,
    stakingAddress: null,
    stakingTokenAddress: null,
    nativeSymbol: "BNB",
    nativeName: "BNB",
    explorerUrl: "https://bscscan.com",
    testnet: false
  },
  // Preset — not deployed yet (factoryAddress null). The graduation router
  // for this chain is still TODO-VERIFY (see chains/base.json).
  8453: {
    chainId: 8453,
    accent: "#0052ff",
    accentLight: "#0052ff",
    accentText: "#ffffff",
    name: "Base Chain",
    rpcUrl: "https://mainnet.base.org",
    factoryAddress: null,
    stakingAddress: null,
    stakingTokenAddress: null,
    nativeSymbol: "ETH",
    nativeName: "Ether",
    explorerUrl: "https://basescan.org",
    testnet: false
  }
};

/* Display order in the network switcher dropdown (default chain first). */
const PADHAUS_CHAIN_ORDER = [4663, 56, 8453];

/* Active chain when the user has never picked one. */
const PADHAUS_DEFAULT_CHAIN_ID = 4663;

/* Tokens hidden from the site's listings (internal test tokens). They still
 * exist on-chain; the web simply never displays them. Keys are chain ids,
 * values are lowercase token addresses. */
const PADHAUS_HIDDEN_TOKENS = {
  97: ["0x0b33c280a570b5f1897839b0be2daefafad2841e"]
};

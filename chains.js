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
 *                                The token staked on this chain ($PHAUS,
 *                                once it launches).
 *   nativeSymbol   string        Native coin symbol (ETH, BNB, …).
 *   nativeName     string        Native coin name (for wallet_addEthereumChain).
 *   explorerUrl    string|null   Block explorer (null if not yet verified).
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
  },
  // OFFICIAL factory deployed 2026-12-08 from the official deployer wallet
  // (see deployment-bsc-mainnet.json in launchpad-proto).
  56: {
    chainId: 56,
    accent: "#f0b90b",
    accentLight: "#a87b05",
    accentText: "#111111",
    name: "Binance Smart Chain",
    rpcUrl: "https://bsc-dataseed.bnbchain.org",
    factoryAddress: "0x54F804803C71aDA30e32c72EFEd0D52109004752",
    stakingAddress: null,
    stakingTokenAddress: null,
    nativeSymbol: "BNB",
    nativeName: "BNB",
    explorerUrl: "https://bscscan.com",
  },
  // OFFICIAL factory deployed 2026-12-08 from the official deployer wallet
  // (see deployment-base.json in launchpad-proto).
  8453: {
    chainId: 8453,
    accent: "#0052ff",
    accentLight: "#0052ff",
    accentText: "#ffffff",
    name: "Base Chain",
    rpcUrl: "https://mainnet.base.org",
    factoryAddress: "0x54F804803C71aDA30e32c72EFEd0D52109004752",
    stakingAddress: null,
    stakingTokenAddress: null,
    nativeSymbol: "ETH",
    nativeName: "Ether",
    explorerUrl: "https://basescan.org",
  }
};

/* Display order in the network switcher dropdown (default chain first). */
const PADHAUS_CHAIN_ORDER = [4663, 56, 8453];

/* Active chain when the user has never picked one. */
const PADHAUS_DEFAULT_CHAIN_ID = 4663;

/* Tokens hidden from the site's listings. They still exist on-chain;
 * the web simply never displays them. Keys are chain ids, values are
 * lowercase token addresses. */
const PADHAUS_HIDDEN_TOKENS = {};

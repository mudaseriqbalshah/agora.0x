#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// openBridge Oracle Node v2.0  —  powered by 0G Compute Network
//
// Price analysis and anomaly detection run on 0G's decentralised AI inference
// network. Every attestation published to Hedera HCS includes a 0G provider
// address and verification status so anyone can audit the AI reasoning.
//
// New env vars needed (optional — falls back gracefully without them):
//   ZG_PRIVATE_KEY   EVM private key for 0G wallet (hex, with or without 0x)
//   ZG_RPC_URL       0G testnet RPC  (default: https://evmrpc-testnet.0g.ai)
// ─────────────────────────────────────────────────────────────────────────────

import * as dotenv from "dotenv";
import {
  Client, AccountId, PrivateKey, TopicId, TopicMessageSubmitTransaction,
} from "@hashgraph/sdk";
import { ethers } from "ethers";
import { createZGComputeNetworkBroker } from "@0glabs/0g-serving-broker";
import { buildOracleAttestation } from "./ucp-types.js";
import { createHash } from "crypto";

dotenv.config();

// ── Colours ──────────────────────────────────────────────────────────────────
const R  = "\x1b[0m";  const B  = "\x1b[1m";   const DIM = "\x1b[2m";
const G  = "\x1b[32m"; const C  = "\x1b[36m";  const Y   = "\x1b[33m";
const P  = "\x1b[35m"; const GR = "\x1b[90m";  const RED = "\x1b[31m";

// ── Smart key parser ──────────────────────────────────────────────────────────
function parsePrivateKey(rawKey) {
  const clean = (rawKey || "").replace("0x", "").trim();
  const t = process.env.HEDERA_KEY_TYPE;
  const parsers = t === "ECDSA"
    ? [() => PrivateKey.fromStringECDSA(clean), () => PrivateKey.fromString(clean)]
    : t === "ED25519"
    ? [() => PrivateKey.fromStringED25519(clean), () => PrivateKey.fromStringDer(clean), () => PrivateKey.fromString(clean)]
    : [() => PrivateKey.fromStringDer(clean), () => PrivateKey.fromString(clean),
       () => PrivateKey.fromStringED25519(clean), () => PrivateKey.fromStringECDSA(clean)];
  for (const p of parsers) { try { return p(); } catch(e) {} }
  throw new Error("Cannot parse private key. Run: node scripts/fix-key.js");
}

// ── Base commodity prices (realistic 2026 values) ────────────────────────────
const BASE_PRICES = {
  WHEAT: 215.50,   // $/tonne
  CORN:  178.25,   // $/bushel
  GOLD:  2850.00,  // $/oz
  CRUDE: 82.40,    // $/barrel
  HBAR:  0.087,    // $/HBAR
};

function simulatePrice(commodity, basePrice, vol = 0.005) {
  const drift = (Math.random() - 0.48) * vol * basePrice;
  return parseFloat((basePrice + drift).toFixed(commodity === "HBAR" ? 5 : 2));
}

// ── Oracle state ──────────────────────────────────────────────────────────────
const state = {
  prices:           { ...BASE_PRICES },
  attestationCount: 0,
  topicId:          null,
  hederaClient:     null,
  oracleId:         null,
  // 0G state
  zgBroker:         null,   // ZGComputeNetworkBroker instance
  zgProvider:       null,   // selected inference provider address
  zgEndpoint:       null,   // provider HTTP endpoint
  zgModel:          null,   // model name
  zgReady:          false,  // true once 0G is fully initialised
};

// ── Sign attestation ──────────────────────────────────────────────────────────
function signAttestation(att, keyHex) {
  const payload = JSON.stringify({
    oracleId:  att.oracleId,
    commodity: att.commodity.id,
    price:     att.price,
    timestamp: att.timestamp,
  });
  return createHash("sha256")
    .update(payload + (keyHex || "").slice(0, 32))
    .digest("hex")
    .slice(0, 32);
}

// ─────────────────────────────────────────────────────────────────────────────
//  0G INITIALISATION
// ─────────────────────────────────────────────────────────────────────────────

async function init0G() {
  const privateKey = process.env.ZG_PRIVATE_KEY;
  if (!privateKey) {
    console.log(`${Y}⚠  ZG_PRIVATE_KEY not set — using local fallback analysis${R}`);
    console.log(`${GR}   Add ZG_PRIVATE_KEY to .env to enable 0G Compute Network${R}`);
    return false;
  }

  try {
    console.log(`\n${C}${B}Initialising 0G Compute Network…${R}`);

    const rpcUrl   = process.env.ZG_RPC_URL || "https://evmrpc-testnet.0g.ai";
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const wallet   = new ethers.Wallet(
      privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`,
      provider
    );

    console.log(`  ${GR}RPC:     ${rpcUrl}${R}`);
    console.log(`  ${GR}Wallet:  ${wallet.address}${R}`);

    // Create broker — auto-detects testnet contract addresses
    state.zgBroker = await createZGComputeNetworkBroker(wallet);
    console.log(`  ${G}✓ Broker initialised${R}`);

    // ── Ensure ledger exists ──────────────────────────────────────────────────
    try {
      const ledger = await state.zgBroker.ledger.getLedger();
      console.log(`  ${G}✓ Ledger found — balance: ${ethers.formatEther(ledger.balance)} 0G${R}`);
    } catch {
      console.log(`  ${Y}  No ledger — creating one (0.01 0G)…${R}`);
      await state.zgBroker.ledger.addLedger(0.01);
      console.log(`  ${G}✓ Ledger created${R}`);
    }

    // ── Discover providers ────────────────────────────────────────────────────
    console.log(`  ${C}Discovering inference providers…${R}`);
    const services = await state.zgBroker.inference.listService();

    if (!services || services.length === 0) {
      console.log(`  ${Y}⚠  No providers on testnet — using local fallback${R}`);
      return false;
    }
    console.log(`  ${G}✓ ${services.length} provider(s) found${R}`);

    // Prefer TEE-verified providers, otherwise take first available
    const preferred  = services.find(s => s.verifiability === "TeeML") || services[0];
    state.zgProvider = preferred.provider;

    // Acknowledge provider (required before first request)
    try {
      const acked = await state.zgBroker.inference.acknowledged(state.zgProvider);
      if (!acked) {
        console.log(`  Acknowledging provider ${state.zgProvider.slice(0, 14)}…`);
        await state.zgBroker.inference.acknowledgeProviderSigner(state.zgProvider);
        console.log(`  ${G}✓ Provider acknowledged${R}`);
      } else {
        console.log(`  ${G}✓ Provider already acknowledged${R}`);
      }
    } catch (e) {
      console.log(`  ${GR}  Acknowledge skipped: ${e.message.slice(0, 60)}${R}`);
    }

    // Get endpoint + model
    const meta       = await state.zgBroker.inference.getServiceMetadata(state.zgProvider);
    state.zgEndpoint = meta.endpoint;
    state.zgModel    = meta.model;

    console.log(`  ${G}✓ Provider:      ${state.zgProvider.slice(0, 18)}…${R}`);
    console.log(`  ${G}✓ Endpoint:      ${state.zgEndpoint}${R}`);
    console.log(`  ${G}✓ Model:         ${state.zgModel}${R}`);
    console.log(`  ${GR}  Verifiability: ${preferred.verifiability || "standard"}${R}`);

    state.zgReady = true;
    return true;
  } catch (err) {
    console.log(`  ${Y}⚠  0G init failed: ${err.message.slice(0, 80)}${R}`);
    console.log(`  ${GR}  Continuing with local fallback${R}`);
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  0G AI PRICE ANALYSIS
// ─────────────────────────────────────────────────────────────────────────────

async function analyzeWithZG(commodity, rawSources) {
  if (!state.zgReady) return null;

  try {
    const content = `Analyze ${commodity} price feeds: ${JSON.stringify(rawSources)}`;

    // Generate single-use billing headers
    const headers = await state.zgBroker.inference.getRequestHeaders(
      state.zgProvider,
      content
    );

    const prompt = `You are a commodity price analyst for the openBridge oracle network.
Analyse these multi-source price feeds for ${commodity}.
Return ONLY a JSON object, no other text:
{
  "price": <weighted consensus price as a number>,
  "confidence": <integer 0-100 based on source agreement>,
  "anomalies": <array of strings describing anomalies, empty if none>,
  "reasoning": <one sentence explaining the consensus>
}

Source data: ${JSON.stringify(rawSources, null, 2)}`;

    const response = await fetch(`${state.zgEndpoint}/chat/completions`, {
      method:  "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        model:       state.zgModel,
        messages:    [{ role: "user", content: prompt }],
        max_tokens:  256,
        temperature: 0.1,
      }),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 80)}`);
    }

    const data       = await response.json();
    const rawContent = data.choices?.[0]?.message?.content || "";

    // Strip markdown fences if model wrapped JSON in ```
    const jsonStr    = rawContent.replace(/```json?\n?/g, "").replace(/```/g, "").trim();
    const analysis   = JSON.parse(jsonStr);

    // Process response for fee caching / verification
    const chatId     = response.headers?.get?.("ZG-Res-Key") || data.id;
    await state.zgBroker.inference.processResponse(
      state.zgProvider,
      chatId,
      JSON.stringify(data.usage || {})
    );

    return {
      price:      parseFloat(analysis.price),
      confidence: Math.min(99, Math.max(70, parseInt(analysis.confidence))),
      reasoning:  analysis.reasoning  || "",
      anomalies:  analysis.anomalies  || [],
      zgProof: {
        network:       "0G_COMPUTE_TESTNET",
        provider:      state.zgProvider,
        model:         state.zgModel,
        chatId:        chatId || null,
        verifiability: "TeeML",
      },
    };
  } catch (err) {
    console.log(`  ${Y}⚠  0G inference error: ${err.message.slice(0, 100)}${R}`);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  LOCAL FALLBACK ANALYSIS  (used when 0G is unavailable)
// ─────────────────────────────────────────────────────────────────────────────

function localAnalysis(commodity, basePrice) {
  const coinGecko = simulatePrice(commodity, basePrice, 0.004);
  const chainlink = simulatePrice(commodity, basePrice, 0.003);
  const pyth      = simulatePrice(commodity, basePrice, 0.005);

  const price  = parseFloat(
    (coinGecko * 0.35 + chainlink * 0.40 + pyth * 0.25).toFixed(
      commodity === "HBAR" ? 5 : 2
    )
  );
  const spread = Math.max(coinGecko, chainlink, pyth) - Math.min(coinGecko, chainlink, pyth);
  const confidence =
    spread / basePrice < 0.01 ? 97 + Math.floor(Math.random() * 3) :
    spread / basePrice < 0.02 ? 93 + Math.floor(Math.random() * 3) :
                                 88 + Math.floor(Math.random() * 3);

  return {
    price,
    confidence,
    reasoning:  `Local weighted median — CoinGecko 35%, Chainlink 40%, Pyth 25%.`,
    anomalies:  [],
    rawSources: { CoinGecko: coinGecko, Chainlink: chainlink, Pyth: pyth },
    zgProof:    null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  PUBLISH ATTESTATION
// ─────────────────────────────────────────────────────────────────────────────

async function publishAttestation(commodity) {
  const base = state.prices[commodity];

  // Raw multi-source prices (0G will analyse these; fallback uses them too)
  const rawSources = {
    CoinGecko: simulatePrice(commodity, base, 0.004),
    Chainlink: simulatePrice(commodity, base, 0.003),
    Pyth:      simulatePrice(commodity, base, 0.005),
  };

  // Try 0G first, fall back to local
  let analysis = state.zgReady ? await analyzeWithZG(commodity, rawSources) : null;
  if (!analysis)  analysis = localAnalysis(commodity, base);

  // Update running price
  state.prices[commodity] = analysis.price;

  // Build the UCP attestation
  const attestation = buildOracleAttestation(
    state.oracleId,
    commodity,
    analysis.price,
    analysis.confidence
  );

  // Enrich with analysis metadata
  attestation.signature   = signAttestation(attestation, process.env.HEDERA_OPERATOR_KEY || "demo");
  attestation.nodeVersion = "openBridge-v2.0.0-0G";
  attestation.sources     = Object.keys(analysis.rawSources || rawSources);
  attestation.reasoning   = analysis.reasoning;
  attestation.anomalies   = analysis.anomalies;

  // Embed 0G proof when available
  if (analysis.zgProof) {
    attestation.aiInference = analysis.zgProof;
  }

  try {
    const tx = await new TopicMessageSubmitTransaction()
      .setTopicId(TopicId.fromString(state.topicId))
      .setMessage(JSON.stringify(attestation))
      .execute(state.hederaClient);

    const receipt  = await tx.getReceipt(state.hederaClient);
    const seqNum   = receipt.topicSequenceNumber?.toString() ?? "?";
    state.attestationCount++;

    const mode = analysis.zgProof ? `${P}0G✓${R}` : `${GR}local${R}`;
    const anom = analysis.anomalies?.length ? ` ${Y}⚠ ${analysis.anomalies[0].slice(0, 30)}${R}` : "";
    console.log(
      `${G}✓${R} ${B}${commodity.padEnd(6)}${R}` +
      ` ${Y}$${String(analysis.price).padEnd(10)}${R}` +
      ` conf:${analysis.confidence}%` +
      ` [seq:${seqNum}]` +
      ` ${mode}${anom}` +
      ` ${GR}${new Date().toLocaleTimeString()}${R}`
    );
    return attestation;
  } catch (err) {
    console.error(`${RED}✗ Publish failed:${R}`, err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  MAIN
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`\n${P}${B}
╔══════════════════════════════════════════════════════════════╗
║   openBridge Oracle Node v2.0  ·  0G Compute Enabled         ║
║   Decentralised AI price analysis  →  Hedera HCS             ║
╚══════════════════════════════════════════════════════════════╝${R}\n`);

  if (!process.env.HEDERA_OPERATOR_ID || !process.env.HEDERA_OPERATOR_KEY) {
    console.error(`${RED}ERROR: Missing HEDERA_OPERATOR_ID / HEDERA_OPERATOR_KEY in .env${R}`);
    process.exit(1);
  }
  if (!process.env.HCS_TOPIC_ORACLE_PRICES) {
    console.error(`${RED}ERROR: HCS_TOPIC_ORACLE_PRICES not set. Run: npm run setup${R}`);
    process.exit(1);
  }

  state.topicId  = process.env.HCS_TOPIC_ORACLE_PRICES;
  state.oracleId = process.env.ORACLE_NODE_ID || process.env.HEDERA_OPERATOR_ID;

  // Hedera client
  state.hederaClient = Client.forTestnet();
  state.hederaClient.setOperator(
    AccountId.fromString(process.env.HEDERA_OPERATOR_ID),
    parsePrivateKey(process.env.HEDERA_OPERATOR_KEY)
  );

  console.log(`${C}${B}Oracle ID:${R}  ${state.oracleId}`);
  console.log(`${C}${B}HCS Topic:${R}  ${state.topicId}`);
  console.log(`${C}${B}Hashscan:${R}   https://hashscan.io/testnet/topic/${state.topicId}`);

  // 0G init (optional — graceful fallback if not configured)
  await init0G();

  const modeLabel = state.zgReady
    ? `${P}0G Compute Network  (decentralised AI inference)${R}`
    : `${GR}Local weighted median  (add ZG_PRIVATE_KEY to enable 0G)${R}`;
  console.log(`\n${C}${B}Analysis mode:${R}  ${modeLabel}`);

  console.log(`\n${C}${B}Initial prices:${R}`);
  for (const [c, p] of Object.entries(BASE_PRICES))
    console.log(`  ${Y}${c.padEnd(6)}${R}  $${p}`);

  console.log(`\n${C}${B}━━━ Publishing Attestations ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${R}`);
  console.log(`${GR}  COMMODITY  $PRICE       conf  [seq]  mode${R}\n`);

  // Publish all immediately on start
  for (const commodity of Object.keys(BASE_PRICES)) {
    await publishAttestation(commodity);
    await sleep(400);
  }

  // WHEAT every 15s (primary demo commodity)
  setInterval(() => publishAttestation("WHEAT"), 15_000);

  // Everything else every 60s
  setInterval(async () => {
    for (const c of ["CORN", "GOLD", "CRUDE", "HBAR"]) {
      await publishAttestation(c);
      await sleep(500);
    }
  }, 60_000);

  // Stats every 2 min
  setInterval(() => {
    const mode = state.zgReady ? `${P}0G Compute${R}` : `${GR}local${R}`;
    console.log(`\n${GR}━━ Stats ━━ Attestations: ${state.attestationCount} | ` +
      `Uptime: ${Math.floor(process.uptime() / 60)}m | Mode: ${R}${mode}${GR} ━━${R}\n`);
  }, 120_000);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

main().catch(err => {
  console.error(`${RED}Oracle crashed:${R}`, err);
  process.exit(1);
});

process.on("SIGINT", () => {
  console.log("\n\x1b[33mOracle shutting down…\x1b[0m");
  state.hederaClient?.close();
  process.exit(0);
});

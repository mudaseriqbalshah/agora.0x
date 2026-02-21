// UCP Type Definitions

export const UCP_VERSION = "1.0.0";

export const MSG_TYPES = {
  BUY_INTENT: "UCP_BUY_INTENT",
  SELL_INTENT: "UCP_SELL_INTENT",
  ORACLE_PRICE: "UCP_ORACLE_PRICE",
  MATCH: "UCP_MATCH",
  SETTLEMENT: "UCP_SETTLEMENT",
  AGENT_REGISTER: "UCP_AGENT_REGISTER",
};

export const INTENT_STATUS = {
  OPEN: "OPEN",
  MATCHED: "MATCHED",
  EXPIRED: "EXPIRED",
  CANCELLED: "CANCELLED",
};

export function createOraclePriceMessage(commodity, price, confidence, sources) {
  return {
    ucpVersion: UCP_VERSION,
    msgType: MSG_TYPES.ORACLE_PRICE,
    commodity,
    price,
    confidence,
    sources,
    timestamp: new Date().toISOString(),
  };
}

export function createBuyIntent(agentId, commodity, quantity, limitPrice, ttlSeconds = 300) {
  return {
    ucpVersion: UCP_VERSION,
    msgType: MSG_TYPES.BUY_INTENT,
    intentId: `intent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    agentId,
    commodity,
    quantity,
    limitPrice,
    ttlSeconds,
    timestamp: new Date().toISOString(),
  };
}

export function createSellIntent(agentId, commodity, quantity, limitPrice, ttlSeconds = 300) {
  return {
    ucpVersion: UCP_VERSION,
    msgType: MSG_TYPES.SELL_INTENT,
    intentId: `intent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    agentId,
    commodity,
    quantity,
    limitPrice,
    ttlSeconds,
    timestamp: new Date().toISOString(),
  };
}

export function buildOracleAttestation(commodity, price, confidence, sources, topicId) {
  return {
    ucpVersion: UCP_VERSION,
    msgType: "UCP_ORACLE_ATTESTATION",
    topicId,
    commodity,
    price,
    confidence,
    sources,
    validatedAt: new Date().toISOString(),
    attestation: {
      method: "0G_COMPUTE_CONSENSUS",
      outlierThreshold: 0.02,
      sourceCount: sources.length,
    },
  };
}

'use strict';

const { calculateFees } = require('./domain');
const { createExecutionCostModel, normalizeExecutionProfile } = require('./executionProfiles');
const { calculatePerformanceMetrics } = require('./performanceMetrics');

const PORTFOLIO_ENGINE_ID = 'portfolio-reference';
const PORTFOLIO_ENGINE_VERSION = 1;
const CASH_SYMBOL = 'CASH';
const EPSILON = 1e-8;

function round(value, digits = 8) {
  return Number(Number(value).toFixed(digits));
}

function validationError(code, message, details) {
  const error = new RangeError(message);
  error.status = 400;
  error.apiCode = code;
  if (details) error.details = details;
  return error;
}

function finiteNumber(value, label) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (!Number.isFinite(number)) {
    throw validationError('INVALID_PORTFOLIO_STRATEGY', `${label} must be a finite number.`);
  }
  return number;
}

function normalizeConstraints(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw validationError('INVALID_PORTFOLIO_CONSTRAINTS', 'Portfolio constraints must be an object.');
  }
  const maxPositions = input.maxPositions == null ? 25 : finiteNumber(input.maxPositions, 'maxPositions');
  const maxPositionWeight = input.maxPositionWeight == null ? 1 : finiteNumber(input.maxPositionWeight, 'maxPositionWeight');
  const minCashWeight = input.minCashWeight == null ? 0 : finiteNumber(input.minCashWeight, 'minCashWeight');
  const maxTurnoverPerRebalance = input.maxTurnoverPerRebalance == null
    ? null
    : finiteNumber(input.maxTurnoverPerRebalance, 'maxTurnoverPerRebalance');
  if (!Number.isInteger(maxPositions) || maxPositions < 1 || maxPositions > 100) {
    throw validationError('INVALID_PORTFOLIO_CONSTRAINTS', 'maxPositions must be an integer from 1 to 100.');
  }
  if (maxPositionWeight <= 0 || maxPositionWeight > 1) {
    throw validationError('INVALID_PORTFOLIO_CONSTRAINTS', 'maxPositionWeight must be within (0, 1].');
  }
  if (minCashWeight < 0 || minCashWeight >= 1) {
    throw validationError('INVALID_PORTFOLIO_CONSTRAINTS', 'minCashWeight must be within [0, 1).');
  }
  if (maxTurnoverPerRebalance != null && (maxTurnoverPerRebalance <= 0 || maxTurnoverPerRebalance > 2)) {
    throw validationError('INVALID_PORTFOLIO_CONSTRAINTS', 'maxTurnoverPerRebalance must be within (0, 2].');
  }
  return {
    longOnly: true,
    maxPositions,
    maxPositionWeight,
    minCashWeight,
    maxTurnoverPerRebalance
  };
}

function normalizeTargetWeights(rawTargets, symbols, constraints, label) {
  if (!rawTargets || typeof rawTargets !== 'object' || Array.isArray(rawTargets)) {
    throw validationError('INVALID_TARGET_WEIGHTS', `${label} targetWeights must be an object.`);
  }
  const allowed = new Set(symbols);
  const targets = {};
  let explicitCash = false;
  for (const [rawSymbol, rawWeight] of Object.entries(rawTargets)) {
    const symbol = String(rawSymbol).trim().toUpperCase();
    const weight = finiteNumber(rawWeight, `${label}.${symbol || rawSymbol}`);
    if (!symbol) throw validationError('INVALID_TARGET_WEIGHTS', `${label} contains an empty symbol.`);
    if (weight < 0 || weight > 1) {
      throw validationError('INVALID_TARGET_WEIGHTS', `${label}.${symbol} must be within [0, 1].`);
    }
    if (symbol === CASH_SYMBOL) explicitCash = true;
    else if (!allowed.has(symbol)) {
      throw validationError('UNKNOWN_PORTFOLIO_SYMBOL', `${label} references ${symbol}, which is not in the selected universe.`);
    }
    if (Object.hasOwn(targets, symbol)) {
      throw validationError('DUPLICATE_PORTFOLIO_SYMBOL', `${label} contains ${symbol} more than once.`);
    }
    targets[symbol] = weight;
  }

  const investedSymbols = Object.entries(targets).filter(([symbol, weight]) => symbol !== CASH_SYMBOL && weight > EPSILON);
  if (investedSymbols.length > constraints.maxPositions) {
    throw validationError(
      'PORTFOLIO_MAX_POSITIONS_EXCEEDED',
      `${label} selects ${investedSymbols.length} positions; the configured maximum is ${constraints.maxPositions}.`
    );
  }
  for (const [symbol, weight] of investedSymbols) {
    if (weight > constraints.maxPositionWeight + EPSILON) {
      throw validationError(
        'PORTFOLIO_MAX_WEIGHT_EXCEEDED',
        `${label}.${symbol} weight ${weight} exceeds maxPositionWeight ${constraints.maxPositionWeight}.`
      );
    }
  }

  const securityTotal = investedSymbols.reduce((sum, [, weight]) => sum + weight, 0);
  const cashWeight = explicitCash ? (targets[CASH_SYMBOL] || 0) : Math.max(0, 1 - securityTotal);
  const total = securityTotal + cashWeight;
  if (Math.abs(total - 1) > EPSILON) {
    throw validationError('INVALID_TARGET_WEIGHTS', `${label} security and CASH weights must sum to 1; received ${round(total, 10)}.`);
  }
  if (cashWeight + EPSILON < constraints.minCashWeight) {
    throw validationError(
      'PORTFOLIO_MIN_CASH_VIOLATION',
      `${label} CASH weight ${cashWeight} is below minCashWeight ${constraints.minCashWeight}.`
    );
  }
  const normalized = { [CASH_SYMBOL]: round(cashWeight, 12) };
  for (const symbol of [...symbols].sort()) normalized[symbol] = round(targets[symbol] || 0, 12);
  return normalized;
}

function normalizeSignalDate(value, label) {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = new Date(text);
  if (!text || !Number.isFinite(parsed.getTime())) {
    throw validationError('INVALID_PORTFOLIO_DECISION_DATE', `${label} must use YYYY-MM-DD or an ISO-8601 timestamp.`);
  }
  return parsed.toISOString();
}

function normalizeScheduledStrategy(input, symbols, rawConstraints = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw validationError('INVALID_PORTFOLIO_STRATEGY', 'A portfolio strategy object is required.');
  }
  const type = String(input.type || input.kind || 'scheduled-target-weights').trim().toLowerCase();
  if (type !== 'scheduled-target-weights') {
    throw validationError(
      'UNSUPPORTED_PORTFOLIO_STRATEGY',
      `Unsupported portfolio strategy ${type}.`,
      { supported: ['scheduled-target-weights'] }
    );
  }
  const constraints = normalizeConstraints(rawConstraints);
  const initialWeights = input.initialWeights == null
    ? { [CASH_SYMBOL]: 1, ...Object.fromEntries([...symbols].sort().map(symbol => [symbol, 0])) }
    : normalizeTargetWeights(input.initialWeights, symbols, constraints, 'strategy.initialWeights');
  if (!Array.isArray(input.decisions)) {
    throw validationError('INVALID_PORTFOLIO_STRATEGY', 'strategy.decisions must be an array.');
  }
  if (input.decisions.length > 1000) {
    throw validationError('PORTFOLIO_DECISION_LIMIT', 'A portfolio backtest supports at most 1,000 decisions.');
  }
  const seenDates = new Set();
  const decisions = input.decisions.map((rawDecision, index) => {
    if (!rawDecision || typeof rawDecision !== 'object' || Array.isArray(rawDecision)) {
      throw validationError('INVALID_PORTFOLIO_STRATEGY', `strategy.decisions[${index}] must be an object.`);
    }
    const signalDate = normalizeSignalDate(
      rawDecision.signalDate ?? rawDecision.signalTimestamp ?? rawDecision.date,
      `strategy.decisions[${index}].signalDate`
    );
    if (seenDates.has(signalDate)) {
      throw validationError('DUPLICATE_PORTFOLIO_DECISION', `Only one allocation decision is allowed at ${signalDate}.`);
    }
    seenDates.add(signalDate);
    const reason = String(rawDecision.reason || 'scheduled_target_weights').trim();
    if (reason.length > 500) {
      throw validationError('INVALID_PORTFOLIO_STRATEGY', `strategy.decisions[${index}].reason exceeds 500 characters.`);
    }
    return {
      id: `D${index + 1}`,
      signalDate,
      reason: reason || 'scheduled_target_weights',
      targetWeights: normalizeTargetWeights(
        rawDecision.targetWeights ?? rawDecision.weights,
        symbols,
        constraints,
        `strategy.decisions[${index}].targetWeights`
      ),
      metadata: rawDecision.metadata && typeof rawDecision.metadata === 'object' && !Array.isArray(rawDecision.metadata)
        ? rawDecision.metadata
        : {}
    };
  }).sort((left, right) => left.signalDate.localeCompare(right.signalDate));

  return {
    contract: 'PortfolioStrategy',
    version: 1,
    type,
    initialWeights,
    decisions,
    constraints
  };
}

function validateBarsBySymbol(barsBySymbol) {
  if (!barsBySymbol || typeof barsBySymbol !== 'object' || Array.isArray(barsBySymbol)) {
    throw validationError('INVALID_PORTFOLIO_MARKET_DATA', 'barsBySymbol must be an object keyed by ticker.');
  }
  const symbols = Object.keys(barsBySymbol).sort();
  if (!symbols.length) throw validationError('INVALID_PORTFOLIO_MARKET_DATA', 'At least one portfolio asset is required.');
  let timeframe = null;
  for (const symbol of symbols) {
    const bars = barsBySymbol[symbol];
    if (!Array.isArray(bars) || bars.length < 2) {
      throw validationError('INSUFFICIENT_PORTFOLIO_MARKET_DATA', `${symbol} requires at least two market bars.`);
    }
    let previousTimestamp = '';
    for (const bar of bars) {
      if (bar.symbol !== symbol) {
        throw validationError('PORTFOLIO_SYMBOL_MISMATCH', `${symbol} market data contains a ${bar.symbol} bar.`);
      }
      if (!bar.timestamp || bar.timestamp <= previousTimestamp) {
        throw validationError('INVALID_PORTFOLIO_MARKET_DATA', `${symbol} bars must have unique ascending timestamps.`);
      }
      if (timeframe == null) timeframe = bar.timeframe;
      if (bar.timeframe !== timeframe) {
        throw validationError('PORTFOLIO_TIMEFRAME_MISMATCH', 'Every portfolio asset must use the same timeframe.');
      }
      for (const field of ['open', 'high', 'low', 'close']) {
        if (!Number.isFinite(bar[field]) || bar[field] <= 0) {
          throw validationError('INVALID_PORTFOLIO_MARKET_DATA', `${symbol} ${bar.timestamp} ${field} must be positive and finite.`);
        }
      }
      previousTimestamp = bar.timestamp;
    }
  }
  return { symbols, timeframe };
}

function alignBars(barsBySymbol) {
  const { symbols, timeframe } = validateBarsBySymbol(barsBySymbol);
  const maps = new Map(symbols.map(symbol => [
    symbol,
    new Map(barsBySymbol[symbol].map(bar => [bar.timestamp, bar]))
  ]));
  const commonTimestamps = barsBySymbol[symbols[0]]
    .map(bar => bar.timestamp)
    .filter(timestamp => symbols.every(symbol => maps.get(symbol).has(timestamp)));
  if (commonTimestamps.length < 2) {
    throw validationError(
      'INSUFFICIENT_COMMON_PORTFOLIO_BARS',
      'Selected assets must share at least two exact bar timestamps.'
    );
  }
  return {
    symbols,
    timeframe,
    frames: commonTimestamps.map(timestamp => ({
      timestamp,
      bars: Object.fromEntries(symbols.map(symbol => [symbol, maps.get(symbol).get(timestamp)]))
    })),
    alignment: {
      method: 'exact-timestamp-intersection',
      commonBarCount: commonTimestamps.length,
      firstTimestamp: commonTimestamps[0],
      lastTimestamp: commonTimestamps.at(-1),
      inputBarCounts: Object.fromEntries(symbols.map(symbol => [symbol, barsBySymbol[symbol].length])),
      droppedBarCounts: Object.fromEntries(symbols.map(symbol => [symbol, barsBySymbol[symbol].length - commonTimestamps.length]))
    }
  };
}

function maximumAffordableQuantity(cash, referencePrice, side, costModel) {
  const executionPrice = costModel.executionPrice(referencePrice, side);
  let quantity = Math.max(0, Math.floor(cash / executionPrice));
  while (quantity > 0) {
    const fees = costModel.fees(quantity, executionPrice, side);
    if (quantity * executionPrice + fees.totalFees <= cash + EPSILON) return quantity;
    quantity -= 1;
  }
  return 0;
}

function portfolioValue(positions, cash, frame, priceField = 'close') {
  return cash + Object.entries(positions).reduce(
    (sum, [symbol, position]) => sum + position.quantity * frame.bars[symbol][priceField],
    0
  );
}

function weightsAt(positions, cash, frame, priceField = 'close') {
  const equity = portfolioValue(positions, cash, frame, priceField);
  const weights = { [CASH_SYMBOL]: equity > 0 ? cash / equity : 1 };
  for (const symbol of Object.keys(frame.bars).sort()) {
    weights[symbol] = equity > 0
      ? (positions[symbol]?.quantity || 0) * frame.bars[symbol][priceField] / equity
      : 0;
  }
  return Object.fromEntries(Object.entries(weights).map(([symbol, weight]) => [symbol, round(weight, 10)]));
}

function equalWeightBuyAndHold(frames, symbols, startingCash, costModel) {
  let cash = startingCash;
  const quantities = {};
  let totalFees = 0;
  let totalSlippage = 0;
  const allocation = startingCash / symbols.length;
  for (const symbol of symbols) {
    const referencePrice = frames[0].bars[symbol].open;
    const quantity = maximumAffordableQuantity(Math.min(cash, allocation), referencePrice, 'buy', costModel);
    const price = costModel.executionPrice(referencePrice, 'buy');
    const fees = quantity > 0 ? costModel.fees(quantity, price, 'buy') : { totalFees: 0 };
    cash -= quantity * price + fees.totalFees;
    quantities[symbol] = quantity;
    totalFees += fees.totalFees;
    totalSlippage += costModel.slippageCost(quantity, referencePrice, price);
  }
  const endingEquity = cash + symbols.reduce(
    (sum, symbol) => sum + quantities[symbol] * frames.at(-1).bars[symbol].close,
    0
  );
  return {
    kind: 'equal-weight-buy-and-hold',
    entrySemantics: 'benchmark-first-common-bar-open',
    entryTimestamp: frames[0].timestamp,
    symbols,
    quantities,
    totalFees: round(totalFees, 2),
    modeledSlippage: round(totalSlippage, 2),
    endingEquity: round(endingEquity, 2),
    totalReturn: round(endingEquity / startingCash - 1)
  };
}

function resolveDecisionIndexes(decisions, frames) {
  const byTimestamp = new Map(frames.map((frame, index) => [frame.timestamp, index]));
  const byDate = new Map();
  frames.forEach((frame, index) => {
    const date = frame.timestamp.slice(0, 10);
    if (!byDate.has(date)) byDate.set(date, index);
  });
  const resolved = new Map();
  for (const decision of decisions) {
    const index = decision.signalDate.length === 10
      ? byDate.get(decision.signalDate)
      : byTimestamp.get(decision.signalDate);
    if (index == null) {
      throw validationError(
        'PORTFOLIO_DECISION_BAR_NOT_FOUND',
        `Decision ${decision.id} at ${decision.signalDate} does not match a common completed bar.`
      );
    }
    if (index >= frames.length - 1) {
      throw validationError(
        'PORTFOLIO_DECISION_CANNOT_EXECUTE',
        `Decision ${decision.id} at ${decision.signalDate} has no following common bar on which to execute.`
      );
    }
    resolved.set(index, decision);
  }
  return resolved;
}

class PortfolioBacktestEngine {
  constructor({ feeCalculator = calculateFees, executionProfile = 'baseline' } = {}) {
    this.id = PORTFOLIO_ENGINE_ID;
    this.version = PORTFOLIO_ENGINE_VERSION;
    this.feeCalculator = feeCalculator;
    this.executionProfile = normalizeExecutionProfile(executionProfile);
  }

  run({
    barsBySymbol,
    strategy,
    constraints = {},
    startingCash,
    executionProfile = this.executionProfile,
    riskFreeRate = 0
  }) {
    if (!Number.isFinite(startingCash) || startingCash <= 0) {
      throw validationError('INVALID_PORTFOLIO_STARTING_CASH', 'startingCash must be a positive finite number.');
    }
    const aligned = alignBars(barsBySymbol);
    const effectiveConstraints = constraints && Object.keys(constraints).length
      ? constraints
      : (strategy?.constraints || {});
    const normalizedStrategy = normalizeScheduledStrategy(strategy, aligned.symbols, effectiveConstraints);
    const decisionIndexes = resolveDecisionIndexes(normalizedStrategy.decisions, aligned.frames);
    const costModel = createExecutionCostModel(executionProfile, { baseFeeCalculator: this.feeCalculator });
    const positions = Object.fromEntries(aligned.symbols.map(symbol => [symbol, {
      quantity: 0,
      averageCost: 0,
      entryBarIndex: null,
      lifecycleRealizedPnl: 0
    }]));
    const orders = [];
    const fills = [];
    const rebalances = [];
    const roundTrips = [];
    const cashHistory = [];
    const positionHistory = [];
    const equityHistory = [];
    const allocationHistory = [];
    let cash = startingCash;
    let totalFees = 0;
    let totalSlippage = 0;
    let pendingDecision = null;
    let peakEquity = startingCash;

    const executeFill = ({
      symbol,
      side,
      quantity,
      requestedQuantity = quantity,
      frame,
      frameIndex,
      rebalance,
      targetWeight
    }) => {
      if (quantity <= 0) return null;
      const position = positions[symbol];
      const referencePrice = frame.bars[symbol].open;
      const price = costModel.executionPrice(referencePrice, side);
      const fees = costModel.fees(quantity, price, side);
      const modeledSlippage = costModel.slippageCost(quantity, referencePrice, price);
      const notional = quantity * price;
      let realizedPnl = null;

      if (side === 'sell') {
        const allocatedCost = position.averageCost * quantity;
        const proceeds = notional - fees.totalFees;
        realizedPnl = proceeds - allocatedCost;
        cash += proceeds;
        position.quantity -= quantity;
        position.lifecycleRealizedPnl += realizedPnl;
        if (position.quantity === 0) {
          roundTrips.push({
            symbol,
            pnl: round(position.lifecycleRealizedPnl, 2),
            entryBarIndex: position.entryBarIndex,
            exitBarIndex: frameIndex,
            holdingBars: position.entryBarIndex == null ? 0 : frameIndex - position.entryBarIndex
          });
          position.averageCost = 0;
          position.entryBarIndex = null;
          position.lifecycleRealizedPnl = 0;
        }
      } else {
        const priorQuantity = position.quantity;
        const priorCost = position.averageCost * priorQuantity;
        cash -= notional + fees.totalFees;
        position.quantity += quantity;
        position.averageCost = (priorCost + notional + fees.totalFees) / position.quantity;
        if (priorQuantity === 0) position.entryBarIndex = frameIndex;
      }

      cash = round(cash, 8);
      totalFees = round(totalFees + fees.totalFees, 4);
      totalSlippage = round(totalSlippage + modeledSlippage, 4);
      const fill = {
        id: `PF${fills.length + 1}`,
        orderId: null,
        rebalanceId: rebalance.id,
        decisionId: rebalance.decisionId,
        symbol,
        side,
        signalTimestamp: rebalance.signalTimestamp,
        executedAt: frame.timestamp,
        quantity,
        targetWeight,
        referencePrice: round(referencePrice, 4),
        price: round(price, 4),
        notional: round(notional, 4),
        modeledSlippage: round(modeledSlippage, 4),
        fees: {
          commission: fees.commission,
          spreadCost: fees.spreadCost,
          secFee: fees.secFee,
          total: fees.totalFees
        },
        cashAfter: round(cash, 2),
        positionAfter: position.quantity,
        realizedPnl: realizedPnl == null ? null : round(realizedPnl, 2)
      };
      const order = {
        id: `PO${orders.length + 1}`,
        rebalanceId: rebalance.id,
        decisionId: rebalance.decisionId,
        symbol,
        side,
        signalTimestamp: rebalance.signalTimestamp,
        executeNoEarlierThan: frame.timestamp,
        targetWeight,
        requestedQuantity,
        filledQuantity: quantity,
        status: quantity < requestedQuantity ? 'partially-filled' : 'filled',
        fillId: fill.id
      };
      fill.orderId = order.id;
      orders.push(order);
      fills.push(fill);
      return fill;
    };

    const rebalance = ({ decision, frame, frameIndex, initial = false }) => {
      const targetWeights = initial ? normalizedStrategy.initialWeights : decision.targetWeights;
      const equityAtOpen = portfolioValue(positions, cash, frame, 'open');
      const desiredQuantities = {};
      for (const symbol of aligned.symbols) {
        desiredQuantities[symbol] = Math.max(0, Math.floor(
          targetWeights[symbol] * equityAtOpen / frame.bars[symbol].open
        ));
      }
      const turnover = aligned.symbols.reduce(
        (sum, symbol) => sum + Math.abs(desiredQuantities[symbol] - positions[symbol].quantity) * frame.bars[symbol].open,
        0
      ) / equityAtOpen;
      if (!initial
        && normalizedStrategy.constraints.maxTurnoverPerRebalance != null
        && turnover > normalizedStrategy.constraints.maxTurnoverPerRebalance + EPSILON) {
        throw validationError(
          'PORTFOLIO_TURNOVER_LIMIT_EXCEEDED',
          `Decision ${decision.id} projected turnover ${round(turnover)} exceeds maxTurnoverPerRebalance ${normalizedStrategy.constraints.maxTurnoverPerRebalance}.`
        );
      }
      const record = {
        id: `R${rebalances.length + 1}`,
        decisionId: initial ? null : decision.id,
        reason: initial ? 'initial_allocation' : decision.reason,
        metadata: initial ? {} : decision.metadata,
        signalTimestamp: initial ? null : aligned.frames[frameIndex - 1].timestamp,
        executedAt: frame.timestamp,
        equityBefore: round(equityAtOpen, 2),
        weightsBefore: weightsAt(positions, cash, frame, 'open'),
        targetWeights,
        projectedTurnover: round(turnover),
        fillIds: [],
        status: 'filled'
      };

      for (const symbol of aligned.symbols) {
        const excess = positions[symbol].quantity - desiredQuantities[symbol];
        if (excess > 0) {
          const fill = executeFill({
            symbol,
            side: 'sell',
            quantity: excess,
            frame,
            frameIndex,
            rebalance: record,
            targetWeight: targetWeights[symbol]
          });
          if (fill) record.fillIds.push(fill.id);
        }
      }
      for (const symbol of aligned.symbols) {
        const desired = desiredQuantities[symbol] - positions[symbol].quantity;
        if (desired <= 0) continue;
        const affordable = maximumAffordableQuantity(cash, frame.bars[symbol].open, 'buy', costModel);
        const quantity = Math.min(desired, affordable);
        if (quantity > 0) {
          const fill = executeFill({
            symbol,
            side: 'buy',
            quantity,
            requestedQuantity: desired,
            frame,
            frameIndex,
            rebalance: record,
            targetWeight: targetWeights[symbol]
          });
          if (fill) record.fillIds.push(fill.id);
        }
        if (quantity === 0 && desired > 0) {
          orders.push({
            id: `PO${orders.length + 1}`,
            rebalanceId: record.id,
            decisionId: record.decisionId,
            symbol,
            side: 'buy',
            signalTimestamp: record.signalTimestamp,
            executeNoEarlierThan: frame.timestamp,
            targetWeight: targetWeights[symbol],
            requestedQuantity: desired,
            filledQuantity: quantity,
            status: 'rejected',
            failure: 'Insufficient cash after higher-priority target fills and costs'
          });
        }
      }
      record.status = record.fillIds.length ? 'filled' : 'no-op';
      record.equityAfter = round(portfolioValue(positions, cash, frame, 'open'), 2);
      record.weightsAfter = weightsAt(positions, cash, frame, 'open');
      record.weightDrift = Object.fromEntries(
        Object.keys(targetWeights).map(symbol => [symbol, round(record.weightsAfter[symbol] - targetWeights[symbol], 10)])
      );
      rebalances.push(record);
    };

    const initialInvested = Object.entries(normalizedStrategy.initialWeights)
      .some(([symbol, weight]) => symbol !== CASH_SYMBOL && weight > EPSILON);

    for (let index = 0; index < aligned.frames.length; index += 1) {
      const frame = aligned.frames[index];
      if (index === 0 && initialInvested) {
        rebalance({ decision: null, frame, frameIndex: index, initial: true });
      }
      if (pendingDecision) {
        rebalance({ decision: pendingDecision, frame, frameIndex: index });
        pendingDecision = null;
      }

      const detail = aligned.symbols.map(symbol => ({
        symbol,
        quantity: positions[symbol].quantity,
        averageCost: round(positions[symbol].averageCost, 4),
        marketPrice: round(frame.bars[symbol].close, 4),
        marketValue: round(positions[symbol].quantity * frame.bars[symbol].close, 2)
      }));
      const positionValue = detail.reduce((sum, item) => sum + item.marketValue, 0);
      const equity = cash + positionValue;
      peakEquity = Math.max(peakEquity, equity);
      const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
      const allocations = weightsAt(positions, cash, frame);
      cashHistory.push({ timestamp: frame.timestamp, cash: round(cash, 2) });
      positionHistory.push({
        timestamp: frame.timestamp,
        quantity: detail.reduce((sum, item) => sum + item.quantity, 0),
        marketValue: round(positionValue, 2),
        positions: detail
      });
      equityHistory.push({
        timestamp: frame.timestamp,
        cash: round(cash, 2),
        positionValue: round(positionValue, 2),
        equity: round(equity, 2),
        drawdown: round(drawdown)
      });
      allocationHistory.push({ timestamp: frame.timestamp, weights: allocations });

      if (decisionIndexes.has(index)) pendingDecision = decisionIndexes.get(index);
    }

    const benchmark = equalWeightBuyAndHold(
      aligned.frames,
      aligned.symbols,
      startingCash,
      costModel
    );
    const performance = calculatePerformanceMetrics({
      equityHistory,
      positionHistory,
      fills,
      completedRoundTrips: roundTrips,
      startingCash,
      benchmark,
      totalFees,
      totalSlippage,
      timeframe: aligned.timeframe,
      riskFreeRate
    });
    const alignmentDrops = Object.values(aligned.alignment.droppedBarCounts).reduce((sum, value) => sum + value, 0);
    const warnings = [...performance.warnings];
    if (alignmentDrops > 0) warnings.push({
      code: 'PORTFOLIO_BARS_DROPPED_DURING_ALIGNMENT',
      message: 'Bars without an exact timestamp shared by every selected asset were excluded.',
      evidence: aligned.alignment
    });

    return {
      contract: 'PortfolioBacktestResult',
      version: 1,
      engine: { id: this.id, version: this.version, label: 'Deterministic multi-asset portfolio engine' },
      strategy: normalizedStrategy,
      executionProfile: costModel.profile,
      alignment: aligned.alignment,
      metrics: performance.metrics,
      warnings,
      benchmark,
      decisions: normalizedStrategy.decisions,
      rebalances,
      orders,
      fills,
      roundTrips,
      histories: {
        cash: cashHistory,
        positions: positionHistory,
        allocations: allocationHistory,
        equity: equityHistory,
        returns: performance.returns
      },
      ending: {
        cash: round(cash, 2),
        equity: performance.metrics.endingEquity,
        positions: positionHistory.at(-1)?.positions || [],
        weights: allocationHistory.at(-1)?.weights || {}
      },
      assumptions: [
        'Allocation decisions use completed common bars and execute at the following common bar open.',
        'The optional initial allocation executes at the first common bar open and is a test setup, not a model signal.',
        'Rebalances sell before buying, use whole shares, are long-only, and never borrow cash.',
        `Fills use deterministic next-open execution with ${costModel.profile.slippage.bps} bps adverse slippage and the selected application fee profile.`,
        'Only exact timestamps shared by every selected asset are valued; no stale prices or fabricated bars are used.',
        'The benchmark is an equal-weight buy-and-hold portfolio entered at the first common bar open.',
        'Taxes, corporate actions, liquidity, market impact, partial market fills, and live order routing are not modeled.'
      ]
    };
  }
}

module.exports = {
  CASH_SYMBOL,
  PORTFOLIO_ENGINE_ID,
  PORTFOLIO_ENGINE_VERSION,
  PortfolioBacktestEngine,
  alignBars,
  normalizeConstraints,
  normalizeScheduledStrategy,
  normalizeTargetWeights
};

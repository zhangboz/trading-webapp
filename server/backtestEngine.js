'use strict';

const { calculateFees } = require('./domain');
const { StrategyInterpreter } = require('./strategyInterpreter');

const ENGINE_ID = 'reference';
const ENGINE_VERSION = 2;

function round(value, digits = 8) {
  return Number(Number(value).toFixed(digits));
}

function maximumAffordableQuantity(cash, price) {
  let quantity = Math.max(0, Math.floor(cash / (price * 1.0005)));
  while (quantity > 0) {
    const fees = calculateFees(quantity, price, 'buy');
    if (quantity * price + fees.totalFees <= cash + 1e-9) return quantity;
    quantity -= 1;
  }
  return 0;
}

function benchmarkBuyAndHold(bars, startingCash) {
  const entryPrice = bars[0].open;
  const quantity = maximumAffordableQuantity(startingCash, entryPrice);
  const fees = quantity > 0 ? calculateFees(quantity, entryPrice, 'buy') : { totalFees: 0 };
  const cash = startingCash - quantity * entryPrice - fees.totalFees;
  const endingEquity = cash + quantity * bars.at(-1).close;
  return {
    entrySemantics: 'benchmark-first-bar-open',
    note: 'The benchmark enters at the first bar open; DSL strategies can signal only after a completed bar and therefore execute no earlier than the next bar.',
    entryTimestamp: bars[0].timestamp,
    entryPrice: round(entryPrice, 4),
    quantity,
    entryFees: round(fees.totalFees, 4),
    endingEquity: round(endingEquity, 2),
    totalReturn: round((endingEquity - startingCash) / startingCash, 8)
  };
}

function validateBars(bars) {
  if (!Array.isArray(bars) || bars.length < 2) {
    throw new RangeError('At least two market bars are required');
  }
  let previousTimestamp = '';
  for (const bar of bars) {
    if (!bar || typeof bar !== 'object') throw new TypeError('Every market bar must be an object');
    if (!bar.timestamp || bar.timestamp <= previousTimestamp) {
      throw new RangeError('Market bars must have unique ascending timestamps');
    }
    for (const field of ['open', 'high', 'low', 'close']) {
      if (!Number.isFinite(bar[field]) || bar[field] <= 0) {
        throw new RangeError(`Market bar ${field} values must be positive finite numbers`);
      }
    }
    previousTimestamp = bar.timestamp;
  }
}

class ReferenceBacktestEngine {
  constructor({ feeCalculator = calculateFees } = {}) {
    this.id = ENGINE_ID;
    this.version = ENGINE_VERSION;
    this.feeCalculator = feeCalculator;
  }

  run({ compiledStrategy, parameters = {}, bars, startingCash }) {
    validateBars(bars);
    if (!Number.isFinite(startingCash) || startingCash <= 0) {
      throw new RangeError('Starting cash must be a positive finite number');
    }

    if (!compiledStrategy || compiledStrategy.contract !== 'StrategyProgram') {
      throw new TypeError('A compiled trading DSL strategy is required');
    }
    const interpreter = new StrategyInterpreter({ compiled: compiledStrategy, bars, parameters });
    const orders = [];
    const trades = [];
    const cashHistory = [];
    const positionHistory = [];
    const equityHistory = [];
    const completedRoundTrips = [];
    let cash = startingCash;
    let quantity = 0;
    let entryCost = 0;
    let entryPrice = null;
    let entryBarIndex = null;
    let pendingOrder = null;
    let totalFees = 0;
    let peakEquity = startingCash;

    for (let index = 0; index < bars.length; index += 1) {
      const bar = bars[index];

      if (pendingOrder) {
        const side = pendingOrder.side;
        let executionQuantity = quantity;
        if (side === 'buy') executionQuantity = maximumAffordableQuantity(cash * pendingOrder.sizeFraction, bar.open);

        if (executionQuantity > 0) {
          const fees = this.feeCalculator(executionQuantity, bar.open, side);
          const notional = executionQuantity * bar.open;
          let realizedPnl = null;

          if (side === 'buy') {
            cash -= notional + fees.totalFees;
            quantity = executionQuantity;
            entryCost = notional + fees.totalFees;
            entryPrice = bar.open;
            entryBarIndex = index;
          } else {
            const proceeds = notional - fees.totalFees;
            cash += proceeds;
            realizedPnl = proceeds - entryCost;
            completedRoundTrips.push(realizedPnl);
            quantity = 0;
            entryCost = 0;
            entryPrice = null;
            entryBarIndex = null;
          }

          cash = round(cash);
          totalFees = round(totalFees + fees.totalFees, 4);
          const trade = {
            id: `T${trades.length + 1}`,
            orderId: pendingOrder.id,
            symbol: bar.symbol,
            side,
            signalTimestamp: pendingOrder.signalTimestamp,
            executedAt: bar.timestamp,
            quantity: executionQuantity,
            price: round(bar.open, 4),
            notional: round(notional, 4),
            fees: {
              commission: fees.commission,
              spreadCost: fees.spreadCost,
              secFee: fees.secFee,
              total: fees.totalFees
            },
            cashAfter: round(cash, 2),
            positionAfter: quantity,
            realizedPnl: realizedPnl == null ? null : round(realizedPnl, 2)
          };
          trades.push(trade);
          pendingOrder.status = 'filled';
          pendingOrder.tradeId = trade.id;
        } else {
          pendingOrder.status = 'rejected';
          pendingOrder.failure = 'Insufficient cash for one whole share';
        }
        pendingOrder = null;
      }

      const positionValue = quantity * bar.close;
      const equity = cash + positionValue;
      peakEquity = Math.max(peakEquity, equity);
      const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
      cashHistory.push({ timestamp: bar.timestamp, cash: round(cash, 2) });
      positionHistory.push({
        timestamp: bar.timestamp,
        quantity,
        marketPrice: round(bar.close, 4),
        marketValue: round(positionValue, 2)
      });
      equityHistory.push({
        timestamp: bar.timestamp,
        cash: round(cash, 2),
        positionValue: round(positionValue, 2),
        equity: round(equity, 2),
        drawdown: round(drawdown, 8)
      });

      if (index < bars.length - 1 && !pendingOrder) {
        const signal = interpreter.evaluate(index, {
          inPosition: quantity > 0,
          entryPrice,
          holdingBars: entryBarIndex == null ? 0 : index - entryBarIndex
        });
        const side = quantity > 0
          ? (signal.exit ? 'sell' : null)
          : (signal.entry ? 'buy' : null);
        if (side) {
          pendingOrder = {
            id: `O${orders.length + 1}`,
            side,
            signalTimestamp: bar.timestamp,
            executeNoEarlierThan: bars[index + 1].timestamp,
            reason: signal.riskReason || `${side}_condition`,
            sizeFraction: side === 'buy' ? signal.sizeFraction : 1,
            status: 'scheduled'
          };
          orders.push(pendingOrder);
        }
      }
    }

    const endingEquity = equityHistory.at(-1).equity;
    const maxDrawdown = Math.max(...equityHistory.map(point => point.drawdown));
    const wins = completedRoundTrips.filter(value => value > 0).length;
    const benchmark = benchmarkBuyAndHold(bars, startingCash);

    return {
      engine: { id: this.id, version: this.version, label: 'Deterministic reference engine' },
      metrics: {
        totalReturn: round((endingEquity - startingCash) / startingCash, 8),
        buyAndHoldReturn: benchmark.totalReturn,
        maximumDrawdown: round(maxDrawdown, 8),
        fillCount: trades.length,
        tradeCount: trades.length,
        completedRoundTrips: completedRoundTrips.length,
        winRate: completedRoundTrips.length ? round(wins / completedRoundTrips.length, 8) : null,
        totalFees: round(totalFees, 2),
        endingEquity: round(endingEquity, 2)
      },
      benchmark,
      orders,
      fills: trades,
      trades,
      histories: { cash: cashHistory, positions: positionHistory, equity: equityHistory },
      assumptions: [
        'Signals use completed bars only and execute no earlier than the following bar open.',
        'Orders fill deterministically at the next bar open with whole shares and no partial fills.',
        'Fees use the application commission, spread-cost, and sell-side SEC-fee assumptions.',
        'Long-only positions are either fully invested or flat; open positions are marked to the final close.',
        'The buy-and-hold benchmark enters at the first bar open; the buy-and-hold DSL example signals on the first completed bar and enters at the second bar open.',
        'This reference engine is deterministic infrastructure, not production-grade fill realism.'
      ]
    };
  }
}

module.exports = {
  ENGINE_ID,
  ENGINE_VERSION,
  ReferenceBacktestEngine,
  benchmarkBuyAndHold,
  maximumAffordableQuantity
};

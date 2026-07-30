'use strict';

const EXAMPLES = [
  {
    id: 'sma-crossover',
    version: 1,
    title: 'SMA crossover',
    source: `strategy sma-crossover version 1
name "Simple moving-average crossover"
description "Enter when the fast average crosses above the slow average and exit on the reverse cross."
summary "Wait for two moving averages, buy on a bullish crossover, and return to cash on a bearish crossover."
market open, high, low, close, volume, bar_index
param fastPeriod integer default 10 min 2 max 200
param slowPeriod integer default 30 min 3 max 500
indicator fast = sma(close, fastPeriod)
indicator slow = sma(close, slowPeriod)
entry = fast > slow
exit = fast < slow
size = all_cash
warmup = slowPeriod`
  },
  {
    id: 'rsi-mean-reversion',
    version: 1,
    title: 'RSI mean reversion',
    source: `strategy rsi-mean-reversion version 1
name "RSI mean reversion"
description "Buy an oversold RSI reading and exit after momentum returns toward neutral."
summary "Use RSI to enter weakness, limit capital at risk, and exit on recovery or a basic risk rule."
market open, high, low, close, volume, bar_index
param rsiPeriod integer default 14 min 2 max 100
param oversold number default 30 min 1 max 49
param exitLevel number default 55 min 50 max 99
param equityPercent number default 75 min 1 max 100
param stopLossPercent number default 8 min 0.1 max 50
indicator momentum = rsi(close, rsiPeriod)
entry = momentum < oversold
exit = momentum > exitLevel
size = percent_equity(equityPercent / 100)
risk stop_loss_pct = stopLossPercent / 100
warmup = rsiPeriod`
  },
  {
    id: 'price-channel-breakout',
    version: 1,
    title: 'Price-channel breakout',
    source: `strategy price-channel-breakout version 1
name "Price-channel breakout"
description "Enter above the prior rolling high and exit below the prior rolling low."
summary "Build a channel from completed historical bars, buy an upside breakout, and exit a downside break."
market open, high, low, close, volume, bar_index
param lookback integer default 20 min 2 max 250
param exitLookback integer default 10 min 2 max 250
param maxHoldingBars integer default 80 min 2 max 500
indicator prior_high = rolling_max(lag(high, 1), lookback)
indicator prior_low = rolling_min(lag(low, 1), exitLookback)
entry = close > prior_high
exit = close < prior_low
size = all_cash
risk max_holding_bars = maxHoldingBars
warmup = lookback`
  },
  {
    id: 'buy-and-hold',
    version: 1,
    title: 'Buy and hold',
    source: `strategy buy-and-hold version 1
name "Buy and hold"
description "Enter after the first completed bar and remain invested for the rest of the run."
summary "A next-bar-entry strategy example; the separate benchmark enters at the first bar open."
market open, high, low, close, volume, bar_index
entry = bar_index == 0
exit = false
size = all_cash
warmup = 1`
  }
];

function getExample(id, version = 1) {
  return EXAMPLES.find(example => example.id === id && example.version === Number(version)) || null;
}

module.exports = { EXAMPLES, getExample };

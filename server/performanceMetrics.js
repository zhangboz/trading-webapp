'use strict';

const MIN_RETURN_OBSERVATIONS = 20;
const DEFAULT_RISK_FREE_RATE = 0;

function round(value, digits = 8) {
  return Number(Number(value).toFixed(digits));
}

function periodsPerYear(timeframe) {
  if (timeframe === '1m') return 252 * 390;
  if (timeframe === '1h') return 252 * 6.5;
  return 252;
}

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function sampleStandardDeviation(values) {
  if (values.length < 2) return null;
  const mean = average(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1));
}

function returnHistory(equityHistory) {
  const returns = [];
  for (let index = 1; index < equityHistory.length; index += 1) {
    const previous = equityHistory[index - 1].equity;
    const current = equityHistory[index].equity;
    returns.push({
      timestamp: equityHistory[index].timestamp,
      return: previous > 0 ? round(current / previous - 1, 12) : null
    });
  }
  return returns;
}

function drawdownSummary(equityHistory) {
  let peak = -Infinity;
  let maximumDrawdown = 0;
  let currentDuration = 0;
  let maximumDuration = 0;
  for (const point of equityHistory) {
    if (point.equity >= peak) {
      peak = point.equity;
      currentDuration = 0;
    } else {
      currentDuration += 1;
      maximumDuration = Math.max(maximumDuration, currentDuration);
      if (peak > 0) maximumDrawdown = Math.max(maximumDrawdown, (peak - point.equity) / peak);
    }
  }
  return { maximumDrawdown: round(maximumDrawdown), maximumDrawdownDurationBars: maximumDuration };
}

function calculatePerformanceMetrics({
  equityHistory,
  positionHistory,
  fills,
  completedRoundTrips,
  startingCash,
  benchmark,
  totalFees,
  totalSlippage,
  timeframe = '1d',
  riskFreeRate = DEFAULT_RISK_FREE_RATE
}) {
  const warnings = [];
  const returns = returnHistory(equityHistory);
  const finiteReturns = returns.map(item => item.return).filter(Number.isFinite);
  const endingEquity = equityHistory.at(-1)?.equity ?? startingCash;
  const totalReturn = startingCash > 0 ? endingEquity / startingCash - 1 : null;
  const benchmarkReturn = benchmark?.totalReturn ?? null;
  const excessReturn = Number.isFinite(benchmarkReturn) ? totalReturn - benchmarkReturn : null;
  const annualPeriods = periodsPerYear(timeframe);
  const enoughReturns = finiteReturns.length >= MIN_RETURN_OBSERVATIONS;
  const annualizedReturn = enoughReturns && totalReturn > -1
    ? (1 + totalReturn) ** (annualPeriods / finiteReturns.length) - 1
    : null;
  const standardDeviation = enoughReturns ? sampleStandardDeviation(finiteReturns) : null;
  const annualizedVolatility = standardDeviation == null ? null : standardDeviation * Math.sqrt(annualPeriods);
  const periodRiskFree = (1 + riskFreeRate) ** (1 / annualPeriods) - 1;
  const meanReturn = enoughReturns ? average(finiteReturns) : null;
  const sharpeRatio = standardDeviation > 0
    ? (meanReturn - periodRiskFree) / standardDeviation * Math.sqrt(annualPeriods)
    : null;
  const downsideSquares = enoughReturns
    ? finiteReturns.map(value => Math.min(0, value - periodRiskFree) ** 2)
    : [];
  const downsideDeviation = downsideSquares.length
    ? Math.sqrt(average(downsideSquares))
    : null;
  const sortinoRatio = downsideDeviation > 0
    ? (meanReturn - periodRiskFree) / downsideDeviation * Math.sqrt(annualPeriods)
    : null;
  const drawdown = drawdownSummary(equityHistory);
  const calmarRatio = annualizedReturn != null && drawdown.maximumDrawdown > 0
    ? annualizedReturn / drawdown.maximumDrawdown
    : null;

  const roundTrips = completedRoundTrips || [];
  const pnls = roundTrips.map(item => typeof item === 'number' ? item : item.pnl).filter(Number.isFinite);
  const wins = pnls.filter(value => value > 0);
  const losses = pnls.filter(value => value < 0);
  const averageWin = average(wins);
  const averageLoss = average(losses);
  const payoffRatio = averageWin != null && averageLoss != null ? averageWin / Math.abs(averageLoss) : null;
  const grossProfit = wins.reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(losses.reduce((sum, value) => sum + value, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : null;
  const exposurePercentage = positionHistory.length
    ? positionHistory.filter(item => item.quantity > 0).length / positionHistory.length
    : 0;
  const averageEquity = average(equityHistory.map(item => item.equity)) || startingCash;
  const turnover = averageEquity > 0
    ? fills.reduce((sum, fill) => sum + fill.notional, 0) / averageEquity
    : null;
  const holdingPeriods = roundTrips.map(item => item.holdingBars).filter(Number.isFinite);

  if (!enoughReturns) warnings.push({
    code: 'INSUFFICIENT_RETURN_OBSERVATIONS',
    message: `Annualized return, volatility, and risk-adjusted ratios require at least ${MIN_RETURN_OBSERVATIONS} per-bar returns.`,
    evidence: { observedReturns: finiteReturns.length, requiredReturns: MIN_RETURN_OBSERVATIONS }
  });
  if (enoughReturns && standardDeviation === 0) warnings.push({
    code: 'ZERO_RETURN_VARIANCE',
    message: 'Sharpe ratio is undefined because per-bar returns have zero variance.',
    evidence: { observedReturns: finiteReturns.length }
  });
  if (enoughReturns && downsideDeviation === 0) warnings.push({
    code: 'NO_DOWNSIDE_DEVIATION',
    message: 'Sortino ratio is undefined because no return fell below the risk-free per-bar target.',
    evidence: { annualRiskFreeRate: riskFreeRate }
  });
  if (roundTrips.length < 5) warnings.push({
    code: 'TOO_FEW_COMPLETED_ROUND_TRIPS',
    message: 'Trade statistics are weak because fewer than five completed round trips were observed.',
    evidence: { completedRoundTrips: roundTrips.length, suggestedMinimum: 5 }
  });
  if (Number.isFinite(excessReturn) && excessReturn < 0) warnings.push({
    code: 'UNDERPERFORMS_BUY_AND_HOLD',
    message: 'The strategy historical return is below the buy-and-hold benchmark for this dataset.',
    evidence: { totalReturn: round(totalReturn), buyAndHoldReturn: benchmarkReturn, excessReturn: round(excessReturn) }
  });

  return {
    metrics: {
      totalReturn: round(totalReturn),
      annualizedReturn: annualizedReturn == null ? null : round(annualizedReturn),
      buyAndHoldReturn: benchmarkReturn,
      excessReturn: excessReturn == null ? null : round(excessReturn),
      annualizedVolatility: annualizedVolatility == null ? null : round(annualizedVolatility),
      sharpeRatio: sharpeRatio == null ? null : round(sharpeRatio),
      sortinoRatio: sortinoRatio == null ? null : round(sortinoRatio),
      maximumDrawdown: drawdown.maximumDrawdown,
      maximumDrawdownDurationBars: drawdown.maximumDrawdownDurationBars,
      calmarRatio: calmarRatio == null ? null : round(calmarRatio),
      fillCount: fills.length,
      tradeCount: fills.length,
      completedRoundTrips: roundTrips.length,
      winRate: pnls.length ? round(wins.length / pnls.length) : null,
      averageWin: averageWin == null ? null : round(averageWin, 2),
      averageLoss: averageLoss == null ? null : round(averageLoss, 2),
      payoffRatio: payoffRatio == null ? null : round(payoffRatio),
      profitFactor: profitFactor == null ? null : round(profitFactor),
      exposurePercentage: round(exposurePercentage),
      turnover: turnover == null ? null : round(turnover),
      averageHoldingPeriodBars: holdingPeriods.length ? round(average(holdingPeriods), 4) : null,
      totalFees: round(totalFees, 2),
      modeledSlippage: round(totalSlippage, 2),
      endingEquity: round(endingEquity, 2),
      annualRiskFreeRate: riskFreeRate,
      returnObservationCount: finiteReturns.length,
      periodsPerYear: annualPeriods
    },
    returns,
    warnings
  };
}

module.exports = {
  DEFAULT_RISK_FREE_RATE,
  MIN_RETURN_OBSERVATIONS,
  calculatePerformanceMetrics,
  drawdownSummary,
  periodsPerYear,
  returnHistory,
  sampleStandardDeviation
};

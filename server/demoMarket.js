const DEMO_DATA_VERSION = 3;
const { sessionForDate } = require('./marketSessionCalendar');

// Fixed salts give each symbol an independent, reproducible stream and keep the
// three-year sample representative rather than selecting an extreme random path.
const DEMO_STOCKS = [
  {
    symbol: 'AAPL',
    name: 'Apple Inc.',
    exchange: 'NASDAQ',
    initialPrice: 142,
    drift: 0.00038,
    volatility: 0.016,
    baseVolume: 62_000_000,
    seedSalt: 889
  },
  {
    symbol: 'MSFT',
    name: 'Microsoft Corporation',
    exchange: 'NASDAQ',
    initialPrice: 255,
    drift: 0.00043,
    volatility: 0.0145,
    baseVolume: 27_000_000,
    seedSalt: 998
  },
  {
    symbol: 'NVDA',
    name: 'NVIDIA Corporation',
    exchange: 'NASDAQ',
    initialPrice: 23,
    drift: 0.00145,
    volatility: 0.025,
    baseVolume: 48_000_000,
    seedSalt: 204
  },
  {
    symbol: 'TSLA',
    name: 'Tesla, Inc.',
    exchange: 'NASDAQ',
    initialPrice: 210,
    drift: 0.00022,
    volatility: 0.031,
    baseVolume: 96_000_000,
    seedSalt: 518
  },
  {
    symbol: 'MU',
    name: 'Micron Technology, Inc.',
    exchange: 'NASDAQ',
    initialPrice: 58,
    drift: 0.00048,
    volatility: 0.023,
    baseVolume: 19_000_000,
    seedSalt: 641
  },
  {
    symbol: 'SPY',
    name: 'SPDR S&P 500 ETF Trust',
    exchange: 'NYSE ARCA',
    initialPrice: 390,
    drift: 0.00031,
    volatility: 0.0105,
    baseVolume: 74_000_000,
    seedSalt: 377
  }
];

function hashSeed(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function createPrng(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function createNormalSample(random) {
  let spare = null;
  return () => {
    if (spare !== null) {
      const result = spare;
      spare = null;
      return result;
    }

    let first;
    let second;
    let radiusSquared;
    do {
      first = random() * 2 - 1;
      second = random() * 2 - 1;
      radiusSquared = first ** 2 + second ** 2;
    } while (radiusSquared === 0 || radiusSquared >= 1);

    const scale = Math.sqrt((-2 * Math.log(radiusSquared)) / radiusSquared);
    spare = second * scale;
    return first * scale;
  };
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function roundPrice(value) {
  return Number(value.toFixed(4));
}

function dateFromIso(value) {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime())) {
    throw new TypeError(`Invalid ISO date: ${value}`);
  }
  return date;
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function selectRegime(random, normal, volatility) {
  const draw = random();
  let volatilityMultiplier;

  if (draw < 0.19) volatilityMultiplier = 0.68 + random() * 0.14;
  else if (draw < 0.72) volatilityMultiplier = 0.9 + random() * 0.24;
  else if (draw < 0.94) volatilityMultiplier = 1.2 + random() * 0.3;
  else volatilityMultiplier = 1.65 + random() * 0.55;

  return {
    daysRemaining: 18 + Math.floor(random() * 58),
    volatilityMultiplier,
    driftBias: normal() * volatility * 0.035
  };
}

function makeCandle(stock, date, previousClose, state, random, normal) {
  if (state.regime.daysRemaining <= 0) {
    state.regime = selectRegime(random, normal, stock.volatility);
  }
  state.regime.daysRemaining -= 1;

  state.volatilityMemory = clamp(
    state.volatilityMemory * 0.91 + normal() * 0.105,
    -0.55,
    0.65
  );
  const effectiveVolatility = stock.volatility
    * state.regime.volatilityMultiplier
    * Math.exp(state.volatilityMemory);

  const hasEvent = random() < 0.012;
  const eventDirection = random() < 0.57 ? -1 : 1;
  const eventSize = hasEvent
    ? eventDirection * stock.volatility * (3.1 + random() * 3.9)
    : 0;
  const eventIsGap = hasEvent && random() < 0.48;

  const ordinaryGap = normal() * effectiveVolatility * (0.21 + random() * 0.13);
  const gapReturn = clamp(
    ordinaryGap + (eventIsGap ? eventSize : 0),
    -0.27,
    0.27
  );

  const innovation = normal() * effectiveVolatility;
  state.returnMemory = state.returnMemory * 0.13 + innovation;
  const sessionReturn = clamp(
    stock.drift
      + state.regime.driftBias
      + state.returnMemory
      + (hasEvent && !eventIsGap ? eventSize : 0),
    -0.32,
    0.32
  );

  const open = Math.max(0.01, previousClose * Math.exp(gapReturn));
  const close = Math.max(0.01, open * Math.exp(sessionReturn));

  const eventRangeBoost = hasEvent ? effectiveVolatility * (0.12 + random() * 0.35) : 0;
  const upperWickReturn = effectiveVolatility
    * (0.055 + Math.abs(normal()) * 0.2 + random() * 0.075)
    + eventRangeBoost * random();
  const lowerWickReturn = effectiveVolatility
    * (0.055 + Math.abs(normal()) * 0.2 + random() * 0.075)
    + eventRangeBoost * random();

  const high = Math.max(open, close) * Math.exp(upperWickReturn);
  const low = Math.max(0.0001, Math.min(open, close) * Math.exp(-lowerWickReturn));

  const roundedOpen = Math.max(0.0001, roundPrice(open));
  const roundedClose = Math.max(0.0001, roundPrice(close));
  const roundedHigh = Math.max(roundedOpen, roundedClose, roundPrice(high));
  const roundedLow = Math.max(
    0.0001,
    Math.min(roundedOpen, roundedClose, roundPrice(low))
  );

  const fullRangeReturn = Math.log(roundedHigh / roundedLow);
  const totalReturnMagnitude = Math.abs(gapReturn) + Math.abs(sessionReturn);
  const activityMultiplier = 0.68
    + totalReturnMagnitude * 13
    + fullRangeReturn * 9
    + (hasEvent ? 0.65 : 0);
  const volumeNoise = Math.exp(normal() * 0.22);
  const volume = Math.max(
    1,
    Math.round(stock.baseVolume * activityMultiplier * volumeNoise)
  );

  return {
    symbol: stock.symbol,
    date,
    open: roundedOpen,
    high: roundedHigh,
    low: roundedLow,
    close: roundedClose,
    volume,
    source: 'DEMO'
  };
}

function generateDemoCandles({
  stocks = DEMO_STOCKS,
  startDate,
  endDate,
  seedVersion = DEMO_DATA_VERSION
}) {
  const start = dateFromIso(startDate);
  const end = dateFromIso(endDate);
  if (end < start) throw new RangeError('endDate must be on or after startDate');

  const rows = [];
  for (const stock of stocks) {
    const random = createPrng(
      hashSeed(`demo-market-v${seedVersion}:${stock.symbol}:${stock.seedSalt || 0}`)
    );
    const normal = createNormalSample(random);
    const state = {
      regime: { daysRemaining: 0 },
      returnMemory: 0,
      volatilityMemory: 0
    };
    let previousClose = stock.initialPrice;

    for (
      const cursor = new Date(start);
      cursor <= end;
      cursor.setUTCDate(cursor.getUTCDate() + 1)
    ) {
      if (!sessionForDate(isoDate(cursor)).isOpen) continue;

      const candle = makeCandle(
        stock,
        isoDate(cursor),
        previousClose,
        state,
        random,
        normal
      );
      rows.push(candle);
      previousClose = candle.close;
    }
  }

  return rows;
}

module.exports = {
  DEMO_DATA_VERSION,
  DEMO_STOCKS,
  generateDemoCandles
};

#!/usr/bin/env python3
"""
Bulk download historical stock data using yfinance and store in SQLite.

Usage:
    python bulk_download.py                    # Download default watchlist (5 years)
    python bulk_download.py --years 20         # 20 years of data
    python bulk_download.py --tickers AAPL MSFT GOOGL  # Custom tickers
    python bulk_download.py --full             # Full S&P 500 + NASDAQ-100 (20 years)
    python bulk_download.py --list             # Show cached data stats

Requirements:
    pip install yfinance pandas
"""

import argparse
import json
import sqlite3
import time
from datetime import datetime, timedelta
from pathlib import Path

try:
    import yfinance as yf
except ImportError:
    print("Error: yfinance not installed. Run: pip install yfinance")
    exit(1)

# Default watchlist - common stocks for backtesting
DEFAULT_TICKERS = [
    # Tech Giants
    "AAPL", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "TSLA",
    # Finance
    "JPM", "BAC", "GS", "MS", "V", "MA", "WFC", "C", "BLK", "SCHW",
    # Healthcare
    "JNJ", "UNH", "PFE", "ABBV", "MRK", "TMO", "ABT", "DHR", "BMY", "AMGN",
    # Consumer
    "WMT", "HD", "COST", "NKE", "SBUX", "MCD", "TGT", "LOW", "TJX", "PG",
    # Energy
    "XOM", "CVX", "COP", "SLB", "EOG", "PSX", "VLO", "MPC",
    # Industrial
    "BA", "CAT", "HON", "UPS", "GE", "RTX", "LMT", "DE", "MMM", "UNP",
    # ETFs
    "SPY", "QQQ", "IWM", "VTI", "VOO", "VEA", "VWO", "GLD", "SLV", "TLT",
    # Canada (TSX)
    "RY.TO", "TD.TO", "ENB.TO", "CNQ.TO", "SU.TO", "BNS.TO", "BMO.TO", "CM.TO",
]

# Full list - S&P 500 most popular + NASDAQ-100 (no penny stocks)
FULL_TICKERS = [
    # S&P 500 - Top holdings by market cap (as of 2024)
    "AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL", "GOOG", "BRK-B", "AVGO", "TSLA",
    "JPM", "V", "UNH", "XOM", "JNJ", "SPGI", "PG", "HD", "MA", "CVX",
    "LLY", "MRK", "PEP", "COST", "ABBV", "KO", "WMT", "MCD", "CSCO", "ADBE",
    "DHR", "ACN", "NKE", "TMO", "ABT", "CRM", "WFC", "NEE", "VZ", "TXN",
    "PM", "BMY", "RTX", "QCOM", "LIN", "UPS", "HON", "ORCL", "COP", "AMGN",
    "LOW", "IBM", "GS", "CAT", "INTC", "AMD", "MS", "DE", "NOW", "INTU",
    "ISRG", "SBUX", "AMAT", "BKNG", "SYK", "LMT", "MDT", "GE", "ADP", "GILD",
    "PLD", "TJX", "SPG", "APD", "NFLX", "BLK", "VRTX", "CME", "BA", "CVS",
    "REGN", "SCHW", "MDLZ", "LRCX", "ZTS", "USB", "PNC", "CB", "MMC", "PFE",
    "C", "CI", "CARR", "TGT", "ICE", "MU", "DUK", "SO", "ITW", "CL",
    "FIS", "NSC", "WM", "ETN", "MCO", "EOG", "PSX", "PGR", "SLB", "NSC",
    # NASDAQ-100 additional
    "META", "NVDA", "TSLA", "AVGO", "COST", "PEP", "CSCO", "ADBE", "INTU", "QCOM",
    "AMD", "INTC", "AMAT", "LRCX", "KLAC", "NXPI", "MRVL", "SNPS", "CDNS", "MCHP",
    "ASML", "AAPL", "MSFT", "GOOGL", "GOOG", "AMZN", "NFLX", "SBUX", "PYPL", "ADSK",
    "EA", "ROST", "INTU", "MNST", "KDP", "CTSH", "PCAR", "FAST", "SIRI", "VRSK",
    "CTAS", "CSGP", "CEIX", "FANG", "ODFL", "IDXX", "BIIB", "ILMN", "SGEN", "GILD",
    "VXUS", "BND", "AGG", "BNDX", "BSV", "IVV", "VEA", "VTV", "VUG", "VIG",
    # Popular trading stocks
    "GME", "AMC", "BB", "NOK", "PLTR", "SOFI", "RIVN", "LCID", "F", "GM",
    "AAL", "DAL", "UAL", "LUV", "JBLU", "ALK", "HA", "SAVE", "SPIR", "CHTR",
    # Crypto-related
    "COIN", "MSTR", "MARA", "RIOT", "HUT", "CLSK", "BTBT", "HIVE", "BITF", "WULF",
    # Canada TSX (major)
    "RY.TO", "TD.TO", "ENB.TO", "CNQ.TO", "SU.TO", "BNS.TO", "BMO.TO", "CM.TO",
    "TRI.TO", "BCE.TO", "T.TO", "FNV.TO", "ABX.TO", "SHOP.TO", "CSU.TO", "ATD.TO",
    "POW.TO", "SLF.TO", "MFC.TO", "FFH.TO", "CAR.TO", "WCN.TO", "GIB-A.TO", "OTEX.TO",
    # International popular ADRs
    "NIO", "XPEV", "LI", "BABA", "JD", "PDD", "BIDU", "NKE", "TSM", "ASML",
    "TM", "HMC", "SONY", "SNE", "PANW", "ZS", "CRWD", "NET", "DDOG", "SNOW",
    # Semiconductors
    "TSM", "INTC", "AMD", "NVDA", "AVGO", "QCOM", "TXN", "MU", "AMAT", "LRCX",
    "KLAC", "MRVL", "NXPI", "ON", "SWKS", "MPWR", "ADI", "MCHP", "STM", "SNPS",
]

DB_PATH = Path(__file__).parent.parent / "data" / "trading.db"


def get_db_connection():
    """Connect to SQLite database."""
    if not DB_PATH.exists():
        print(f"Error: Database not found at {DB_PATH}")
        print("Run the trading webapp once to initialize the database.")
        exit(1)
    
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def download_ticker(ticker: str, years: int = 5) -> list[dict]:
    """Download historical data for a single ticker."""
    end_date = datetime.now()
    start_date = end_date - timedelta(days=years * 365)
    
    print(f"  {ticker}...", end=" ", flush=True)
    
    try:
        stock = yf.Ticker(ticker)
        df = stock.history(start=start_date, end=end_date, auto_adjust=False)
        
        if df.empty:
            print("No data (may be delisted or invalid)")
            return []
        
        records = []
        for date, row in df.iterrows():
            records.append({
                'symbol': ticker.upper(),
                'date': date.strftime('%Y-%m-%d'),
                'open': round(float(row['Open']), 4) if row['Open'] else None,
                'high': round(float(row['High']), 4) if row['High'] else None,
                'low': round(float(row['Low']), 4) if row['Low'] else None,
                'close': round(float(row['Close']), 4) if row['Close'] else None,
                'volume': int(row['Volume']) if row['Volume'] else 0,
            })
        
        # Filter out records with None values
        records = [r for r in records if all(r[k] is not None for k in ['open', 'high', 'low', 'close'])]
        
        print(f"{len(records)} days")
        return records
        
    except Exception as e:
        print(f"Error: {e}")
        return []


def insert_records(conn: sqlite3.Connection, records: list[dict], source: str = 'yfinance-bulk'):
    """Insert records into price_cache table."""
    if not records:
        return 0
    
    cursor = conn.cursor()
    inserted = 0
    
    for rec in records:
        try:
            cursor.execute("""
                INSERT OR REPLACE INTO price_cache 
                (symbol, date, timestamp, timeframe, open, high, low, close, volume, source, provenance)
                VALUES (?, ?, ?, '1d', ?, ?, ?, ?, ?, ?, ?)
            """, (
                rec['symbol'],
                rec['date'],
                f"{rec['date']}T00:00:00.000Z",
                rec['open'],
                rec['high'],
                rec['low'],
                rec['close'],
                rec['volume'],
                source,
                json.dumps({"provider": "yfinance", "retrieval": "bulk-download"})
            ))
            inserted += 1
        except Exception as e:
            print(f"    Error inserting {rec['symbol']} {rec['date']}: {e}")
    
    conn.commit()
    return inserted


def show_cache_stats(conn: sqlite3.Connection):
    """Display statistics about cached data."""
    cursor = conn.cursor()
    
    # Total records
    cursor.execute("SELECT COUNT(*) FROM price_cache")
    total = cursor.fetchone()[0]
    
    # Records by source
    cursor.execute("""
        SELECT source, COUNT(*) as count, 
               MIN(date) as min_date, 
               MAX(date) as max_date
        FROM price_cache 
        GROUP BY source
    """)
    sources = cursor.fetchall()
    
    # Symbols cached
    cursor.execute("""
        SELECT symbol, COUNT(*) as days, 
               MIN(date) as start, 
               MAX(date) as end
        FROM price_cache 
        GROUP BY symbol
        ORDER BY symbol
    """)
    symbols = cursor.fetchall()
    
    print(f"\n{'='*60}")
    print("PRICE CACHE STATISTICS")
    print(f"{'='*60}")
    print(f"Total records: {total:,}")
    
    print(f"\nBy Source:")
    for row in sources:
        print(f"  {row['source']}: {row['count']:,} records ({row['min_date']} to {row['max_date']})")
    
    print(f"\nCached Symbols ({len(symbols)}):")
    for row in symbols[:20]:  # Show first 20
        print(f"  {row['symbol']:10} {row['days']:5} days ({row['start']} to {row['end']})")
    if len(symbols) > 20:
        print(f"  ... and {len(symbols) - 20} more")


def main():
    parser = argparse.ArgumentParser(description='Bulk download historical stock data')
    parser.add_argument('--tickers', nargs='+', help='Custom ticker list')
    parser.add_argument('--years', type=int, default=5, help='Years of history (default: 5)')
    parser.add_argument('--full', action='store_true', help='Download full ticker list (S&P 500 + NASDAQ-100)')
    parser.add_argument('--list', action='store_true', help='Show cache statistics')
    parser.add_argument('--source', default='yfinance-bulk', help='Source label in DB')
    parser.add_argument('--delay', type=float, default=0.1, help='Delay between requests (seconds)')
    args = parser.parse_args()
    
    # Connect to database
    conn = get_db_connection()
    
    # Show stats mode
    if args.list:
        show_cache_stats(conn)
        conn.close()
        return
    
    # Determine tickers to download
    if args.tickers:
        tickers = args.tickers
    elif args.full:
        tickers = FULL_TICKERS
        if args.years == 5:  # Default, upgrade to 20 for full
            args.years = 20
    else:
        tickers = DEFAULT_TICKERS
    
    print(f"\n{'='*60}")
    print(f"BULK DOWNLOAD")
    print(f"  Tickers: {len(tickers)}")
    print(f"  Years: {args.years}")
    print(f"  Database: {DB_PATH}")
    print(f"{'='*60}\n")
    
    total_records = 0
    failed = []
    start_time = datetime.now()
    
    for i, ticker in enumerate(tickers):
        print(f"[{i+1}/{len(tickers)}] ", end="")
        records = download_ticker(ticker, args.years)
        
        if records:
            inserted = insert_records(conn, records, args.source)
            total_records += inserted
        else:
            failed.append(ticker)
        
        # Small delay to be nice to Yahoo
        time.sleep(args.delay)
    
    elapsed = (datetime.now() - start_time).total_seconds()
    
    print(f"\n{'='*60}")
    print(f"COMPLETE")
    print(f"  Records inserted: {total_records:,}")
    print(f"  Time: {elapsed:.1f}s")
    print(f"  Failed: {len(failed)} tickers")
    if failed:
        print(f"  Failed tickers: {', '.join(failed[:10])}{'...' if len(failed) > 10 else ''}")
    print(f"{'='*60}\n")
    
    # Show updated stats
    show_cache_stats(conn)
    conn.close()


if __name__ == '__main__':
    main()

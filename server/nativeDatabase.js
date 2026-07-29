'use strict';

const fs = require('node:fs');
const path = require('node:path');
const BetterSqlite3 = require('better-sqlite3');

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const CATALOG_ALIAS = 'market_catalog';

function bindArguments(params) {
  if (params == null) return [];
  if (Array.isArray(params)) return params;
  return [params];
}

class NativeStatement {
  constructor(owner, statement) {
    this.owner = owner;
    this.statement = statement;
    this.bound = [];
    this.iterator = null;
    this.current = null;
  }

  bind(params = []) {
    this.bound = bindArguments(params);
    this.iterator = null;
    this.current = null;
    return this;
  }

  step() {
    if (!this.iterator) this.iterator = this.statement.iterate(...this.bound);
    const next = this.iterator.next();
    this.current = next.done ? null : next.value;
    return !next.done;
  }

  getAsObject() {
    return this.current ? { ...this.current } : {};
  }

  run(params = this.bound) {
    const result = this.statement.run(...bindArguments(params));
    this.owner.lastChanges = Number(result.changes || 0);
    return result;
  }

  free() {
    this.iterator?.return?.();
    this.iterator = null;
    this.current = null;
  }
}

class NativeDatabase {
  constructor(filename, {
    readonly = false,
    fileMustExist = false,
    busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
    wal = !readonly
  } = {}) {
    this.filename = filename;
    this.readonly = readonly;
    this.lastChanges = 0;
    this.catalogConnection = null;
    this.connection = new BetterSqlite3(filename, { readonly, fileMustExist });
    this.connection.pragma(`busy_timeout = ${Math.max(0, Number(busyTimeoutMs) || DEFAULT_BUSY_TIMEOUT_MS)}`);
    this.connection.pragma('foreign_keys = ON');
    if (readonly) {
      this.connection.pragma('query_only = ON');
    } else if (wal && filename !== ':memory:') {
      this.connection.pragma('journal_mode = WAL');
      this.connection.pragma('synchronous = NORMAL');
      this.connection.pragma('wal_autocheckpoint = 1000');
    }
  }

  prepare(sql) {
    return new NativeStatement(this, this.connection.prepare(sql));
  }

  prepareCatalog(sql) {
    if (!this.catalogConnection) throw new Error('Market-data catalog is not attached');
    return new NativeStatement(this, this.catalogConnection.prepare(sql));
  }

  run(sql, params = []) {
    const args = bindArguments(params);
    if (args.length) {
      const result = this.connection.prepare(sql).run(...args);
      this.lastChanges = Number(result.changes || 0);
    } else {
      this.connection.exec(sql);
      this.lastChanges = Number(this.connection.prepare('SELECT changes() AS changes').get()?.changes || 0);
    }
    return this;
  }

  exec(sql) {
    const statement = this.connection.prepare(sql);
    if (!statement.reader) {
      const result = statement.run();
      this.lastChanges = Number(result.changes || 0);
      return [];
    }
    const rows = statement.all();
    if (!rows.length) return [];
    const columns = statement.columns().map(item => item.name);
    return [{ columns, values: rows.map(row => columns.map(column => row[column])) }];
  }

  getRowsModified() {
    return this.lastChanges;
  }

  pragma(source, options) {
    return this.connection.pragma(source, options);
  }

  checkpoint() {
    if (!this.readonly && this.filename !== ':memory:') {
      this.connection.pragma('wal_checkpoint(PASSIVE)');
    }
  }

  attachReadOnlyCatalog(catalogPath) {
    const resolved = path.resolve(catalogPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Market-data catalog database was not found: ${resolved}`);
    }
    if (this.filename !== ':memory:' && path.resolve(this.filename) === resolved) {
      throw new Error('The market-data catalog must be different from the selected research database');
    }
    this.detachCatalog();
    this.catalogConnection = new BetterSqlite3(resolved, {
      readonly: true,
      fileMustExist: true
    });
    this.catalogConnection.pragma(`busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    this.catalogConnection.pragma('query_only = ON');
    const required = ['market_data_snapshots', 'market_datasets', 'market_dataset_revisions'];
    const available = new Set(this.catalogConnection.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table'
    `).all().map(row => row.name));
    const missing = required.filter(table => !available.has(table));
    if (missing.length) {
      this.detachCatalog();
      throw new Error(`Market-data catalog is missing required tables: ${missing.join(', ')}`);
    }
    return { path: resolved, alias: CATALOG_ALIAS, readOnly: true };
  }

  detachCatalog() {
    if (this.catalogConnection?.open) this.catalogConnection.close();
    this.catalogConnection = null;
  }

  close() {
    if (!this.connection.open) return;
    this.detachCatalog();
    this.checkpoint();
    this.connection.close();
  }
}

function createNativeDatabase(filename, options = {}) {
  return new NativeDatabase(filename, options);
}

module.exports = {
  CATALOG_ALIAS,
  DEFAULT_BUSY_TIMEOUT_MS,
  NativeDatabase,
  createNativeDatabase
};

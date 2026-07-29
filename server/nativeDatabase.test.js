'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const initSqlJs = require('sql.js');
const { createNativeDatabase } = require('./nativeDatabase');

function rows(database, sql, params = []) {
  const statement = database.prepare(sql);
  try {
    statement.bind(params);
    const result = [];
    while (statement.step()) result.push(statement.getAsObject());
    return result;
  } finally {
    statement.free();
  }
}

test('native adapter opens existing SQL.js files and uses WAL with concurrent readers', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-native-db-'));
  const databasePath = path.join(directory, 'research.db');
  const SQL = await initSqlJs();
  const legacy = new SQL.Database();
  legacy.run('CREATE TABLE evidence (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  legacy.run("INSERT INTO evidence (value) VALUES ('legacy')");
  fs.writeFileSync(databasePath, Buffer.from(legacy.export()));
  legacy.close();

  const writer = createNativeDatabase(databasePath);
  const reader = createNativeDatabase(databasePath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(writer.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(rows(reader, 'SELECT value FROM evidence')[0].value, 'legacy');
    writer.run('BEGIN IMMEDIATE');
    writer.run("INSERT INTO evidence (value) VALUES ('native')");
    assert.equal(rows(reader, 'SELECT COUNT(*) AS count FROM evidence')[0].count, 1);
    writer.run('COMMIT');
    assert.equal(rows(reader, 'SELECT COUNT(*) AS count FROM evidence')[0].count, 2);
    assert.throws(() => reader.run("INSERT INTO evidence (value) VALUES ('forbidden')"), /readonly|read-only/i);
  } finally {
    reader.close();
    writer.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('attached market-data catalog is read-only and remains separate from research writes', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trading-catalog-db-'));
  const researchPath = path.join(directory, 'research.db');
  const catalogPath = path.join(directory, 'catalog.db');
  const catalog = createNativeDatabase(catalogPath);
  catalog.run(`
    CREATE TABLE market_data_snapshots (id TEXT PRIMARY KEY);
    CREATE TABLE market_datasets (id TEXT PRIMARY KEY);
    CREATE TABLE market_dataset_revisions (id TEXT PRIMARY KEY);
    INSERT INTO market_data_snapshots (id) VALUES ('mds_fixture');
  `);
  catalog.close();

  const research = createNativeDatabase(researchPath);
  try {
    research.run('CREATE TABLE local_runs (id TEXT PRIMARY KEY)');
    const attached = research.attachReadOnlyCatalog(catalogPath);
    assert.equal(attached.readOnly, true);
    const catalogStatement = research.prepareCatalog('SELECT id FROM market_data_snapshots');
    assert.equal(catalogStatement.step(), true);
    assert.equal(catalogStatement.getAsObject().id, 'mds_fixture');
    catalogStatement.free();
    research.run("INSERT INTO local_runs (id) VALUES ('run_fixture')");
    assert.throws(
      () => research.prepareCatalog('INSERT INTO market_data_snapshots (id) VALUES (?)').run(['forbidden']),
      /readonly|read-only/i
    );
    assert.equal(rows(research, 'SELECT id FROM local_runs')[0].id, 'run_fixture');
  } finally {
    research.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

'use strict';

const { ServiceError } = require('./backtestService');
const { sessionsBetween } = require('./marketSessionCalendar');
const {
  CROSS_ASSET_ETF_CORE_V1,
  DEFAULT_PROJECTED_BYTES_PER_BAR,
  MAX_PROJECTED_RESPONSE_BYTES,
  MAX_PROJECTED_UPSTREAM_REQUESTS,
  MAX_UNIVERSE_SERIES,
  UNIVERSE_ACQUISITION_PLAN_VERSION,
  UNIVERSE_SNAPSHOT_VERSION,
  createResearchUniverseDefinition,
  hashCanonical,
  validDate
} = require('./researchUniverse');

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function currentIso(now) {
  const value = now();
  const parsed = value instanceof Date ? new Date(value) : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TypeError('Research-universe clock returned an invalid date');
  return parsed.toISOString();
}

function normalizeLimit(value, fallback = 100) {
  return Math.min(200, Math.max(1, Number(value) || fallback));
}

function storedDefinition(row) {
  if (!row) return null;
  const definition = parseJson(row.definition_json);
  if (!definition || definition.contract !== 'ResearchUniverseDefinition') {
    throw new ServiceError(500, 'RESEARCH_UNIVERSE_DEFINITION_CORRUPTED', `Stored research universe ${row.id} is invalid`);
  }
  return definition;
}

function planHashPayload(plan) {
  return {
    contract: 'UniverseAcquisitionPlan',
    version: UNIVERSE_ACQUISITION_PLAN_VERSION,
    definition: plan.definition,
    provider: plan.provider,
    timeframe: plan.timeframe,
    requestedRange: plan.requestedRange,
    cacheMode: plan.cacheMode,
    includeSupport: plan.includeSupport,
    series: plan.series,
    summary: plan.summary
  };
}

function snapshotHashPayload(snapshot) {
  return {
    contract: 'UniverseSnapshot',
    version: UNIVERSE_SNAPSHOT_VERSION,
    definition: snapshot.definition,
    acquisitionPlan: snapshot.acquisitionPlan,
    provider: snapshot.provider,
    timeframe: snapshot.timeframe,
    requestedRange: snapshot.requestedRange,
    members: snapshot.members,
    supportSeries: snapshot.supportSeries
  };
}

function plannedSessionCount(intervals, requestedRange) {
  const selected = Array.isArray(intervals) && intervals.length
    ? intervals
    : [requestedRange];
  return selected.reduce((total, interval) => {
    if (!validDate(interval?.startDate) || !validDate(interval?.endDate) || interval.startDate > interval.endDate) {
      return total;
    }
    return total + sessionsBetween(interval.startDate, interval.endDate).filter(item => item.isOpen).length;
  }, 0);
}

function projectedBytes(estimate, requestedRange) {
  const supplied = Number(estimate?.projectedResponseBytes ?? estimate?.estimatedResponseBytes);
  if (Number.isFinite(supplied) && supplied >= 0) return Math.ceil(supplied);
  const calls = Math.max(0, Number(estimate?.estimatedUpstreamRequests) || 0);
  if (!calls) return 0;
  return plannedSessionCount(estimate?.networkIntervals, requestedRange) * DEFAULT_PROJECTED_BYTES_PER_BAR;
}

function compactEstimate(estimate, requestedRange) {
  const upstreamRequests = Math.max(0, Number(estimate?.estimatedUpstreamRequests) || 0);
  const blockingReasons = Array.isArray(estimate?.blockingReasons)
    ? estimate.blockingReasons.map(String)
    : [];
  return {
    contract: 'UniverseMemberAcquisitionEstimate',
    version: 1,
    fullyCovered: estimate?.fullyCovered === true,
    cachedBarCount: Math.max(0, Number(estimate?.cachedBarCount) || 0),
    projectedUpstreamRequests: upstreamRequests,
    projectedNewSymbols: Math.max(0, Number(estimate?.estimatedNewSymbols) || 0),
    projectedResponseBytes: projectedBytes(estimate, requestedRange),
    networkIntervals: Array.isArray(estimate?.networkIntervals)
      ? estimate.networkIntervals.map(interval => ({
        startDate: String(interval.startDate),
        endDate: String(interval.endDate)
      }))
      : [],
    allowedByProviderBudget: estimate?.allowedByLocalBudget !== false,
    blockingReasons
  };
}

function acquisitionMember(row) {
  const result = parseJson(row.result_json, null);
  return {
    ordinal: Number(row.ordinal),
    symbol: row.symbol,
    role: row.role,
    category: row.category,
    state: row.state,
    attempts: Number(row.attempts),
    request: parseJson(row.request_json, {}),
    estimate: parseJson(row.estimate_json, {}),
    datasetId: row.dataset_id || null,
    revisionId: row.revision_id || null,
    snapshotId: row.snapshot_id || null,
    snapshotHash: row.snapshot_hash || null,
    evidence: result,
    error: row.error_code ? {
      code: row.error_code,
      message: row.error_message || 'Acquisition failed'
    } : null,
    timestamps: {
      startedAt: row.started_at || null,
      completedAt: row.completed_at || null,
      updatedAt: row.updated_at
    }
  };
}

function createResearchUniverseService({
  queryAll,
  queryOne,
  runSQL,
  write,
  datasetService,
  tiingoCacheService,
  now = () => new Date()
}) {
  if (![queryAll, queryOne, runSQL, write].every(item => typeof item === 'function')) {
    throw new TypeError('Research universe service requires database query and write functions');
  }
  if (!datasetService || typeof datasetService.syncTiingoDataset !== 'function') {
    throw new TypeError('Research universe service requires datasetService.syncTiingoDataset');
  }
  if (!tiingoCacheService || typeof tiingoCacheService.estimate !== 'function') {
    throw new TypeError('Research universe service requires tiingoCacheService.estimate');
  }
  let acquisitionQueue = Promise.resolve();

  function dbDefinition(id) {
    return storedDefinition(queryOne('SELECT * FROM research_universe_definitions WHERE id = ?', [id]));
  }

  function getDefinition(id) {
    const normalized = String(id || '').trim().toLowerCase();
    if (normalized === CROSS_ASSET_ETF_CORE_V1.id) {
      const persisted = dbDefinition(normalized);
      if (persisted && persisted.hash !== CROSS_ASSET_ETF_CORE_V1.hash) {
        throw new ServiceError(
          409,
          'BUILT_IN_UNIVERSE_DEFINITION_CONFLICT',
          `Stored definition ${normalized} conflicts with the built-in definition`
        );
      }
      return persisted || CROSS_ASSET_ETF_CORE_V1;
    }
    const definition = dbDefinition(normalized);
    if (!definition) {
      throw new ServiceError(404, 'RESEARCH_UNIVERSE_NOT_FOUND', `Research universe ${id} was not found`);
    }
    return definition;
  }

  function listDefinitions() {
    const definitions = queryAll('SELECT * FROM research_universe_definitions ORDER BY id ASC')
      .map(storedDefinition);
    const byId = new Map(definitions.map(definition => [definition.id, definition]));
    if (!byId.has(CROSS_ASSET_ETF_CORE_V1.id)) {
      byId.set(CROSS_ASSET_ETF_CORE_V1.id, CROSS_ASSET_ETF_CORE_V1);
    }
    return [...byId.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  function persistDefinition(definition) {
    const existing = dbDefinition(definition.id);
    if (existing) {
      if (existing.hash !== definition.hash) {
        throw new ServiceError(
          409,
          'RESEARCH_UNIVERSE_ID_CONFLICT',
          `Research universe ${definition.id} already exists with different content`,
          { existingHash: existing.hash, proposedHash: definition.hash }
        );
      }
      return existing;
    }
    const createdAt = currentIso(now);
    write(() => runSQL(`INSERT INTO research_universe_definitions (
      id, contract_version, canonical_hash, name, definition_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)`, [
      definition.id,
      definition.version,
      definition.hash,
      definition.name,
      JSON.stringify(definition),
      createdAt
    ]));
    return definition;
  }

  function registerDefinition(input) {
    return persistDefinition(createResearchUniverseDefinition(input));
  }

  async function planAcquisition(definitionOrId, options = {}) {
    const definition = typeof definitionOrId === 'string'
      ? getDefinition(definitionOrId)
      : createResearchUniverseDefinition(definitionOrId);
    const startDate = String(options.startDate || definition.requestedRange.startDate);
    const endDate = String(options.endDate || definition.requestedRange.endDate);
    if (!validDate(startDate) || !validDate(endDate) || startDate > endDate) {
      throw new ServiceError(
        400,
        'INVALID_UNIVERSE_ACQUISITION_RANGE',
        'Universe acquisition requires an ordered YYYY-MM-DD startDate and endDate'
      );
    }
    const cacheMode = String(options.cacheMode || 'cache-first').trim().toLowerCase();
    const includeSupport = options.includeSupport !== false;
    const selectedSeries = [
      ...definition.members,
      ...(includeSupport ? definition.supportSeries : [])
    ];
    const series = [];
    for (const item of selectedSeries) {
      const request = {
        symbol: item.symbol,
        timeframe: definition.timeframe,
        startDate,
        endDate,
        timezone: 'America/New_York',
        session: 'us-equities-core',
        adjustmentStatus: definition.provider.adjustmentStatus,
        cacheMode
      };
      try {
        const rawEstimate = await tiingoCacheService.estimate(request);
        const estimate = compactEstimate(rawEstimate, { startDate, endDate });
        series.push({
          ordinal: item.ordinal,
          symbol: item.symbol,
          name: item.name,
          category: item.category,
          role: item.role,
          ...(item.role === 'support' ? { purpose: item.purpose, optional: item.optional } : {}),
          request,
          estimate
        });
      } catch (error) {
        series.push({
          ordinal: item.ordinal,
          symbol: item.symbol,
          name: item.name,
          category: item.category,
          role: item.role,
          ...(item.role === 'support' ? { purpose: item.purpose, optional: item.optional } : {}),
          request,
          estimate: {
            contract: 'UniverseMemberAcquisitionEstimate',
            version: 1,
            fullyCovered: false,
            cachedBarCount: 0,
            projectedUpstreamRequests: 0,
            projectedNewSymbols: 0,
            projectedResponseBytes: 0,
            networkIntervals: [],
            allowedByProviderBudget: false,
            blockingReasons: [error.apiCode || 'ACQUISITION_ESTIMATE_FAILED'],
            failure: {
              code: error.apiCode || 'ACQUISITION_ESTIMATE_FAILED',
              message: error.message || 'Acquisition estimate failed'
            }
          }
        });
      }
    }
    const totals = series.reduce((summary, item) => ({
      projectedUpstreamRequests: summary.projectedUpstreamRequests + item.estimate.projectedUpstreamRequests,
      projectedNewSymbols: summary.projectedNewSymbols + item.estimate.projectedNewSymbols,
      projectedResponseBytes: summary.projectedResponseBytes + item.estimate.projectedResponseBytes,
      cachedBarCount: summary.cachedBarCount + item.estimate.cachedBarCount
    }), {
      projectedUpstreamRequests: 0,
      projectedNewSymbols: 0,
      projectedResponseBytes: 0,
      cachedBarCount: 0
    });
    const blockingReasons = [];
    if (series.length > MAX_UNIVERSE_SERIES) blockingReasons.push('universe-member-limit');
    if (totals.projectedUpstreamRequests > MAX_PROJECTED_UPSTREAM_REQUESTS) {
      blockingReasons.push('projected-upstream-request-limit');
    }
    if (totals.projectedResponseBytes > MAX_PROJECTED_RESPONSE_BYTES) {
      blockingReasons.push('projected-response-byte-limit');
    }
    if (series.some(item => !item.estimate.allowedByProviderBudget)) {
      blockingReasons.push('provider-budget-or-estimate-blocked');
    }
    const summary = {
      memberCount: definition.members.length,
      supportSeriesCount: includeSupport ? definition.supportSeries.length : 0,
      totalSeriesCount: series.length,
      fullyCoveredSeriesCount: series.filter(item => item.estimate.fullyCovered).length,
      ...totals,
      limits: {
        maximumSeries: MAX_UNIVERSE_SERIES,
        maximumProjectedUpstreamRequests: MAX_PROJECTED_UPSTREAM_REQUESTS,
        maximumProjectedResponseBytes: MAX_PROJECTED_RESPONSE_BYTES
      },
      canAcquire: blockingReasons.length === 0,
      blockingReasons
    };
    const payload = {
      contract: 'UniverseAcquisitionPlan',
      version: UNIVERSE_ACQUISITION_PLAN_VERSION,
      definition: {
        id: definition.id,
        hash: definition.hash,
        name: definition.name
      },
      provider: definition.provider,
      timeframe: definition.timeframe,
      requestedRange: { startDate, endDate },
      cacheMode,
      includeSupport,
      series,
      summary
    };
    const hash = hashCanonical(payload);
    return {
      ...payload,
      id: `uap_${hash.slice(0, 24)}`,
      hash,
      createdAt: currentIso(now)
    };
  }

  function validatePlan(plan) {
    if (!plan || plan.contract !== 'UniverseAcquisitionPlan' || Number(plan.version) !== UNIVERSE_ACQUISITION_PLAN_VERSION) {
      throw new ServiceError(400, 'INVALID_UNIVERSE_ACQUISITION_PLAN', 'An acquisition requires a UniverseAcquisitionPlan v1 object');
    }
    const actualHash = hashCanonical(planHashPayload(plan));
    if (actualHash !== plan.hash || plan.id !== `uap_${actualHash.slice(0, 24)}`) {
      throw new ServiceError(400, 'UNIVERSE_ACQUISITION_PLAN_INTEGRITY_FAILED', 'The universe acquisition plan hash is invalid');
    }
    if (!plan.summary?.canAcquire) {
      throw new ServiceError(
        422,
        'UNIVERSE_ACQUISITION_PLAN_BLOCKED',
        'The reviewed universe acquisition plan exceeds a limit or provider budget',
        { blockingReasons: plan.summary?.blockingReasons || [] }
      );
    }
    if (Number(plan.summary.totalSeriesCount) > MAX_UNIVERSE_SERIES
      || Number(plan.summary.projectedUpstreamRequests) > MAX_PROJECTED_UPSTREAM_REQUESTS
      || Number(plan.summary.projectedResponseBytes) > MAX_PROJECTED_RESPONSE_BYTES) {
      throw new ServiceError(422, 'UNIVERSE_ACQUISITION_PLAN_BLOCKED', 'The universe acquisition plan exceeds a hard safety limit');
    }
    return plan;
  }

  function persistedPlan(id) {
    const row = queryOne('SELECT * FROM universe_acquisition_plans WHERE id = ?', [id]);
    if (!row) throw new ServiceError(404, 'UNIVERSE_ACQUISITION_NOT_FOUND', `Universe acquisition ${id} was not found`);
    const plan = parseJson(row.plan_json);
    if (!plan) throw new ServiceError(500, 'UNIVERSE_ACQUISITION_PLAN_CORRUPTED', `Stored universe acquisition ${id} has invalid plan data`);
    return { row, plan };
  }

  function persistPlan(plan, definition) {
    persistDefinition(definition);
    const existing = queryOne('SELECT * FROM universe_acquisition_plans WHERE id = ?', [plan.id]);
    if (existing) {
      if (existing.plan_hash !== plan.hash) {
        throw new ServiceError(409, 'UNIVERSE_ACQUISITION_ID_CONFLICT', `Acquisition plan ${plan.id} has conflicting content`);
      }
      return;
    }
    const createdAt = plan.createdAt || currentIso(now);
    write(() => {
      runSQL(`INSERT INTO universe_acquisition_plans (
        id, contract_version, plan_hash, definition_id, definition_hash, state,
        plan_json, snapshot_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'planned', ?, NULL, ?, ?)`, [
        plan.id,
        plan.version,
        plan.hash,
        definition.id,
        definition.hash,
        JSON.stringify(plan),
        createdAt,
        createdAt
      ]);
      for (const item of plan.series) {
        runSQL(`INSERT INTO universe_acquisition_members (
          plan_id, ordinal, symbol, role, category, state, attempts,
          request_json, estimate_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`, [
          plan.id,
          item.ordinal,
          item.symbol,
          item.role,
          item.category,
          JSON.stringify(item.request),
          JSON.stringify(item.estimate),
          createdAt
        ]);
      }
    });
  }

  async function createAcquisitionPlan(definitionOrId, options = {}) {
    const definition = typeof definitionOrId === 'string'
      ? getDefinition(definitionOrId)
      : createResearchUniverseDefinition(definitionOrId);
    const plan = await planAcquisition(definition, options);
    persistPlan(plan, definition);
    return plan;
  }

  function getSnapshot(id) {
    const row = queryOne('SELECT * FROM universe_snapshots WHERE id = ?', [id]);
    if (!row) throw new ServiceError(404, 'UNIVERSE_SNAPSHOT_NOT_FOUND', `Universe snapshot ${id} was not found`);
    const snapshot = parseJson(row.snapshot_json);
    if (!snapshot || snapshot.hash !== row.canonical_hash) {
      throw new ServiceError(500, 'UNIVERSE_SNAPSHOT_CORRUPTED', `Stored universe snapshot ${id} is invalid`);
    }
    return snapshot;
  }

  function listSnapshots({ definitionId = null, limit = 100 } = {}) {
    const params = [];
    const where = definitionId ? 'WHERE definition_id = ?' : '';
    if (definitionId) params.push(String(definitionId));
    params.push(normalizeLimit(limit));
    return queryAll(`SELECT * FROM universe_snapshots ${where} ORDER BY created_at DESC, id ASC LIMIT ?`, params)
      .map(row => getSnapshot(row.id));
  }

  function getAcquisition(id) {
    const { row, plan } = persistedPlan(id);
    const members = queryAll(
      'SELECT * FROM universe_acquisition_members WHERE plan_id = ? ORDER BY ordinal ASC',
      [id]
    ).map(acquisitionMember);
    return {
      contract: 'UniverseAcquisition',
      version: 1,
      id: row.id,
      state: row.state,
      plan,
      progress: {
        completed: members.filter(member => member.state === 'completed').length,
        failed: members.filter(member => member.state === 'failed').length,
        running: members.filter(member => member.state === 'running').length,
        pending: members.filter(member => member.state === 'pending').length,
        total: members.length
      },
      members,
      snapshot: row.snapshot_id ? getSnapshot(row.snapshot_id) : null,
      timestamps: {
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        startedAt: row.started_at || null,
        completedAt: row.completed_at || null
      }
    };
  }

  function listAcquisitions({ limit = 100 } = {}) {
    return queryAll(
      'SELECT id FROM universe_acquisition_plans ORDER BY created_at DESC, id ASC LIMIT ?',
      [normalizeLimit(limit)]
    ).map(row => getAcquisition(row.id));
  }

  function evidenceFromDataset(item, output) {
    const dataset = output?.dataset || output;
    if (!dataset || dataset.contract !== 'MarketDataset') {
      throw new ServiceError(
        422,
        'UNIVERSE_DATASET_ACQUISITION_REJECTED',
        `Acquisition for ${item.symbol} did not produce a persisted market dataset`
      );
    }
    if (dataset.symbol !== item.symbol || dataset.timeframe !== item.request.timeframe) {
      throw new ServiceError(
        422,
        'UNIVERSE_DATASET_IDENTITY_MISMATCH',
        `Acquisition for ${item.symbol} returned a different symbol or timeframe`
      );
    }
    const providerKind = String(dataset.provider?.kind || '');
    if (dataset.provider?.id !== item.request.providerId
      || providerKind === 'demo'
      || providerKind.includes('synthetic')) {
      throw new ServiceError(
        422,
        'UNIVERSE_SYNTHETIC_FALLBACK_FORBIDDEN',
        `Acquisition for ${item.symbol} must use the reviewed real-data provider`
      );
    }
    if (dataset.adjustmentStatus !== item.request.adjustmentStatus) {
      throw new ServiceError(
        422,
        'UNIVERSE_DATASET_ADJUSTMENT_MISMATCH',
        `Acquisition for ${item.symbol} returned a different adjustment policy`
      );
    }
    if (dataset.state !== 'ready'
      || dataset.quality?.valid !== true
      || Number(dataset.availableRange?.barCount) <= 0) {
      throw new ServiceError(
        422,
        'UNIVERSE_DATASET_QUALITY_REJECTED',
        `Acquisition for ${item.symbol} did not produce a non-empty ready dataset with valid quality evidence`
      );
    }
    if (dataset.requestedRange?.startDate !== item.request.startDate
      || dataset.requestedRange?.endDate !== item.request.endDate) {
      throw new ServiceError(
        422,
        'UNIVERSE_DATASET_RANGE_MISMATCH',
        `Acquisition for ${item.symbol} returned a different requested range`
      );
    }
    if (!dataset.currentRevisionId || !dataset.currentSnapshot?.id || !dataset.currentSnapshot?.hash) {
      throw new ServiceError(
        422,
        'UNIVERSE_DATASET_EVIDENCE_INCOMPLETE',
        `Acquisition for ${item.symbol} is missing immutable revision or snapshot evidence`
      );
    }
    return {
      ordinal: item.ordinal,
      symbol: item.symbol,
      name: item.name,
      category: item.category,
      role: item.role,
      ...(item.role === 'support' ? { purpose: item.purpose, optional: item.optional } : {}),
      datasetId: dataset.id,
      revisionId: dataset.currentRevisionId,
      snapshotId: dataset.currentSnapshot.id,
      snapshotHash: dataset.currentSnapshot.hash,
      datasetIdentity: dataset.datasetIdentity,
      provider: dataset.provider,
      adjustmentStatus: dataset.adjustmentStatus,
      requestedRange: dataset.requestedRange,
      availableRange: dataset.availableRange,
      retrievedAt: dataset.retrievedAt,
      sourceBadge: dataset.sourceBadge
    };
  }

  function createSnapshot(plan, definition, members) {
    const resolved = members.map(member => member.evidence);
    const payload = {
      contract: 'UniverseSnapshot',
      version: UNIVERSE_SNAPSHOT_VERSION,
      definition: {
        id: definition.id,
        hash: definition.hash,
        name: definition.name
      },
      acquisitionPlan: { id: plan.id, hash: plan.hash },
      provider: definition.provider,
      timeframe: plan.timeframe,
      requestedRange: plan.requestedRange,
      members: resolved.filter(item => item.role === 'member'),
      supportSeries: resolved.filter(item => item.role === 'support')
    };
    const hash = hashCanonical(payload);
    return {
      ...payload,
      id: `usnap_${hash.slice(0, 24)}`,
      hash,
      createdAt: currentIso(now)
    };
  }

  function persistSnapshot(snapshot) {
    const existing = queryOne('SELECT canonical_hash FROM universe_snapshots WHERE id = ?', [snapshot.id]);
    if (existing) {
      if (existing.canonical_hash !== snapshot.hash) {
        throw new ServiceError(409, 'UNIVERSE_SNAPSHOT_ID_CONFLICT', `Universe snapshot ${snapshot.id} has conflicting content`);
      }
      return snapshot;
    }
    runSQL(`INSERT INTO universe_snapshots (
      id, contract_version, canonical_hash, definition_id, definition_hash,
      acquisition_plan_id, snapshot_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
      snapshot.id,
      snapshot.version,
      snapshot.hash,
      snapshot.definition.id,
      snapshot.definition.hash,
      snapshot.acquisitionPlan.id,
      JSON.stringify(snapshot),
      snapshot.createdAt
    ]);
    return snapshot;
  }

  function notify(onProgress, progress) {
    if (typeof onProgress !== 'function') return;
    try { onProgress(progress); } catch { /* reporting must not alter research state */ }
  }

  function progressEvent(planId, state, members, current = null) {
    return {
      contract: 'UniverseAcquisitionProgress',
      version: 1,
      planId,
      state,
      completed: members.filter(member => member.state === 'completed').length,
      failed: members.filter(member => member.state === 'failed').length,
      total: members.length,
      current
    };
  }

  async function acquireInternal(plan, definition, onProgress) {
    persistPlan(plan, definition);
    const existing = getAcquisition(plan.id);
    if (existing.state === 'completed' && existing.snapshot) return existing;
    const startedAt = existing.timestamps.startedAt || currentIso(now);
    write(() => runSQL(`UPDATE universe_acquisition_plans SET
      state = 'running', started_at = ?, completed_at = NULL, updated_at = ?
      WHERE id = ?`, [startedAt, currentIso(now), plan.id]));
    let visibleMembers = getAcquisition(plan.id).members;
    notify(onProgress, progressEvent(plan.id, 'running', visibleMembers));

    for (const member of visibleMembers) {
      if (member.state === 'completed') continue;
      const item = plan.series.find(candidate => candidate.ordinal === member.ordinal);
      const attemptStartedAt = currentIso(now);
      write(() => runSQL(`UPDATE universe_acquisition_members SET
        state = 'running', attempts = attempts + 1, error_code = NULL, error_message = NULL,
        started_at = ?, completed_at = NULL, updated_at = ?
        WHERE plan_id = ? AND ordinal = ?`, [
        attemptStartedAt,
        attemptStartedAt,
        plan.id,
        member.ordinal
      ]));
      visibleMembers = getAcquisition(plan.id).members;
      notify(onProgress, progressEvent(plan.id, 'running', visibleMembers, {
        symbol: member.symbol,
        ordinal: member.ordinal,
        state: 'running'
      }));
      try {
        const output = await datasetService.syncTiingoDataset({
          ...item.request,
          name: `${item.symbol} · ${definition.name}`
        });
        const evidence = evidenceFromDataset({
          ...item,
          request: { ...item.request, providerId: definition.provider.id }
        }, output);
        const completedAt = currentIso(now);
        write(() => runSQL(`UPDATE universe_acquisition_members SET
          state = 'completed', dataset_id = ?, revision_id = ?, snapshot_id = ?,
          snapshot_hash = ?, result_json = ?, error_code = NULL, error_message = NULL,
          completed_at = ?, updated_at = ?
          WHERE plan_id = ? AND ordinal = ?`, [
          evidence.datasetId,
          evidence.revisionId,
          evidence.snapshotId,
          evidence.snapshotHash,
          JSON.stringify(evidence),
          completedAt,
          completedAt,
          plan.id,
          member.ordinal
        ]));
      } catch (error) {
        const failedAt = currentIso(now);
        write(() => runSQL(`UPDATE universe_acquisition_members SET
          state = 'failed', result_json = NULL, error_code = ?, error_message = ?,
          completed_at = ?, updated_at = ?
          WHERE plan_id = ? AND ordinal = ?`, [
          error.apiCode || 'UNIVERSE_MEMBER_ACQUISITION_FAILED',
          error.message || 'Universe member acquisition failed',
          failedAt,
          failedAt,
          plan.id,
          member.ordinal
        ]));
      }
      visibleMembers = getAcquisition(plan.id).members;
      notify(onProgress, progressEvent(plan.id, 'running', visibleMembers, {
        symbol: member.symbol,
        ordinal: member.ordinal,
        state: visibleMembers.find(item => item.ordinal === member.ordinal)?.state || 'failed'
      }));
    }

    visibleMembers = getAcquisition(plan.id).members;
    const completed = visibleMembers.filter(member => member.state === 'completed').length;
    const failed = visibleMembers.filter(member => member.state === 'failed').length;
    const state = completed === visibleMembers.length
      ? 'completed'
      : completed > 0
        ? 'partial'
        : 'failed';
    const completedAt = currentIso(now);
    write(() => {
      let snapshotId = null;
      if (state === 'completed') {
        const snapshot = createSnapshot(plan, definition, visibleMembers);
        persistSnapshot(snapshot);
        snapshotId = snapshot.id;
      }
      runSQL(`UPDATE universe_acquisition_plans SET
        state = ?, snapshot_id = ?, completed_at = ?, updated_at = ?
        WHERE id = ?`, [state, snapshotId, completedAt, completedAt, plan.id]);
    });
    const result = getAcquisition(plan.id);
    notify(onProgress, progressEvent(plan.id, state, result.members));
    if (failed && state === 'failed') return result;
    return result;
  }

  async function acquire(planOrId, { safetyGate, onProgress = null } = {}) {
    let plan;
    let definition;
    if (typeof planOrId === 'string') {
      ({ plan } = persistedPlan(planOrId));
      definition = getDefinition(plan.definition.id);
    } else {
      plan = planOrId;
      definition = getDefinition(plan?.definition?.id);
    }
    validatePlan(plan);
    if (definition.hash !== plan.definition.hash) {
      throw new ServiceError(409, 'UNIVERSE_DEFINITION_HASH_MISMATCH', 'The acquisition plan refers to a different universe definition revision');
    }
    if (typeof safetyGate !== 'function') {
      throw new ServiceError(
        403,
        'UNIVERSE_ACQUISITION_NOT_AUTHORIZED',
        'Universe acquisition requires an explicit caller-provided safety gate'
      );
    }
    const authorized = await safetyGate({
      action: 'universe.acquire',
      persistentMutation: true,
      networkRequired: Number(plan.summary.projectedUpstreamRequests) > 0,
      plan
    });
    if (authorized !== true) {
      throw new ServiceError(
        403,
        'UNIVERSE_ACQUISITION_NOT_AUTHORIZED',
        'The caller-provided universe acquisition safety gate rejected the action'
      );
    }
    const operation = acquisitionQueue.then(() => acquireInternal(plan, definition, onProgress));
    acquisitionQueue = operation.catch(() => {});
    return operation;
  }

  function verifySnapshot(id) {
    const snapshot = getSnapshot(id);
    const expectedHash = hashCanonical(snapshotHashPayload(snapshot));
    const contractMatches = snapshot.hash === expectedHash
      && snapshot.id === `usnap_${expectedHash.slice(0, 24)}`;
    const series = [...snapshot.members, ...snapshot.supportSeries].map(item => {
      const row = queryOne(`SELECT
          r.id AS revision_id,
          r.dataset_id,
          r.snapshot_id,
          r.snapshot_hash,
          s.canonical_hash
        FROM market_dataset_revisions r
        JOIN market_data_snapshots s ON s.id = r.snapshot_id
        WHERE r.id = ? AND r.dataset_id = ?`, [item.revisionId, item.datasetId]);
      const matches = Boolean(row)
        && row.snapshot_id === item.snapshotId
        && row.snapshot_hash === item.snapshotHash
        && row.canonical_hash === item.snapshotHash;
      return {
        ordinal: item.ordinal,
        symbol: item.symbol,
        role: item.role,
        datasetId: item.datasetId,
        revisionId: item.revisionId,
        snapshotId: item.snapshotId,
        expectedHash: item.snapshotHash,
        actualHash: row?.canonical_hash || null,
        matches,
        reason: !row
          ? 'immutable-revision-or-snapshot-missing'
          : matches
            ? null
            : 'immutable-snapshot-identity-mismatch'
      };
    });
    return {
      contract: 'UniverseSnapshotVerification',
      version: 1,
      snapshotId: snapshot.id,
      definition: snapshot.definition,
      contractMatches,
      matches: contractMatches && series.every(item => item.matches),
      counts: {
        verified: series.filter(item => item.matches).length,
        failed: series.filter(item => !item.matches).length,
        total: series.length
      },
      series
    };
  }

  return {
    acquire,
    createAcquisitionPlan,
    getAcquisition,
    getDefinition,
    getSnapshot,
    listAcquisitions,
    listDefinitions,
    listSnapshots,
    planAcquisition,
    registerDefinition,
    verifySnapshot
  };
}

module.exports = {
  compactEstimate,
  createResearchUniverseService,
  planHashPayload,
  projectedBytes,
  snapshotHashPayload
};

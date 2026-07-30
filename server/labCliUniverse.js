'use strict';

const { ServiceError } = require('./backtestService');

function universeHash({ definitionId = null, snapshotId = null, acquisitionId = null } = {}) {
  const query = new URLSearchParams();
  if (definitionId) query.set('universe', definitionId);
  if (snapshotId) query.set('universeSnapshot', snapshotId);
  if (acquisitionId) query.set('acquisition', acquisitionId);
  return `#/datasets${query.size ? `?${query.toString()}` : ''}`;
}

function compactDefinition(definition, snapshots = []) {
  const latest = snapshots.find(item => item.definition?.id === definition.id) || null;
  return {
    contract: 'TradingLabUniverseSummary',
    version: 1,
    id: definition.id,
    name: definition.name,
    description: definition.description,
    hash: definition.hash,
    provider: definition.provider,
    timeframe: definition.timeframe,
    requestedRange: definition.requestedRange,
    memberCount: definition.members.length,
    supportSeriesCount: definition.supportSeries.length,
    categories: [...new Set(definition.members.map(item => item.category))],
    latestSnapshot: latest ? {
      id: latest.id,
      hash: latest.hash,
      memberCount: latest.members.length,
      supportSeriesCount: latest.supportSeries.length,
      createdAt: latest.createdAt
    } : null,
    appHash: universeHash({
      definitionId: definition.id,
      snapshotId: latest?.id || null
    })
  };
}

function acquisitionMarkdown(acquisition) {
  const plan = acquisition.plan;
  const lines = [
    `# Universe acquisition: ${plan.definition.name}`,
    '',
    `- State: ${acquisition.state}`,
    `- Plan: \`${acquisition.id}\``,
    `- Plan hash: \`${plan.hash}\``,
    `- Range: ${plan.requestedRange.startDate} through ${plan.requestedRange.endDate}`,
    `- Provider: ${plan.provider.id} (${plan.provider.adjustmentStatus})`,
    `- Completed: ${acquisition.progress.completed}/${acquisition.progress.total}`,
    `- Failed: ${acquisition.progress.failed}`,
    `- Projected upstream calls: ${plan.summary.projectedUpstreamRequests}`,
    ''
  ];
  if (acquisition.snapshot) {
    lines.push(
      '## Immutable universe snapshot',
      '',
      `- Snapshot: \`${acquisition.snapshot.id}\``,
      `- Hash: \`${acquisition.snapshot.hash}\``,
      `- Research members: ${acquisition.snapshot.members.length}`,
      `- Support series: ${acquisition.snapshot.supportSeries.length}`,
      ''
    );
  }
  lines.push(
    '## Series',
    '',
    '| Symbol | Role | Category | State | Snapshot |',
    '|---|---|---|---|---|',
    ...acquisition.members.map(item => (
      `| ${item.symbol} | ${item.role} | ${item.category} | ${item.state} | ${item.snapshotId || item.error?.code || '—'} |`
    )),
    '',
    'No synthetic fallback is allowed. Snapshot and provider identities are the evidence of data provenance.'
  );
  return lines.join('\n');
}

async function executeUniverse(action, values, services) {
  const universes = services.universes;
  if (!universes) throw new ServiceError(503, 'UNIVERSE_SERVICE_UNAVAILABLE', 'Research universe service is unavailable');

  if (action === 'list') {
    const limit = values.limit || 20;
    const definitions = universes.listDefinitions();
    const snapshots = universes.listSnapshots({ limit });
    const acquisitions = universes.listAcquisitions({ limit });
    return {
      data: {
        contract: 'TradingLabUniverseCatalog',
        version: 1,
        definitions: definitions.map(item => compactDefinition(item, snapshots)),
        snapshots,
        acquisitions
      },
      appHash: '#/datasets'
    };
  }

  if (action === 'show') {
    let data;
    if (values['universe-id']) data = universes.getDefinition(values['universe-id']);
    else if (values['snapshot-id']) data = universes.getSnapshot(values['snapshot-id']);
    else data = universes.getAcquisition(values['acquisition-id']);
    return {
      data,
      appHash: universeHash({
        definitionId: data.definition?.id || data.id,
        snapshotId: data.contract === 'UniverseSnapshot' ? data.id : data.snapshot?.id,
        acquisitionId: data.contract === 'UniverseAcquisition' ? data.id : null
      }),
      ...(data.contract === 'UniverseAcquisition' ? { markdown: acquisitionMarkdown(data) } : {})
    };
  }

  if (action === 'plan') {
    const options = {
      startDate: values.from,
      endDate: values.to,
      cacheMode: values.mode,
      includeSupport: values['include-support'] !== false
    };
    const plan = typeof universes.createAcquisitionPlan === 'function'
      ? await universes.createAcquisitionPlan(values['universe-id'], options)
      : await universes.planAcquisition(values['universe-id'], options);
    return {
      data: {
        plan,
        review: {
          canAcquire: plan.summary.canAcquire,
          projectedUpstreamRequests: plan.summary.projectedUpstreamRequests,
          projectedResponseBytes: plan.summary.projectedResponseBytes,
          hardLimits: plan.summary.limits,
          blockingReasons: plan.summary.blockingReasons,
          nextCommand: plan.summary.canAcquire
            ? `npm --silent run lab -- universe acquire --plan-id ${plan.id} --yes --allow-network`
            : null
        }
      },
      desiredExitCode: plan.summary.canAcquire ? 0 : 2,
      appHash: universeHash({ definitionId: plan.definition.id, acquisitionId: plan.id })
    };
  }

  if (action === 'acquire') {
    const acquisition = await universes.acquire(values['plan-id'], {
      safetyGate: ({ persistentMutation, networkRequired }) => (
        persistentMutation === true
        && values.yes === true
        && (!networkRequired || values['allow-network'] === true)
      )
    });
    return {
      data: acquisition,
      markdown: acquisitionMarkdown(acquisition),
      desiredExitCode: acquisition.state === 'completed' ? 0 : 2,
      appHash: universeHash({
        definitionId: acquisition.plan.definition.id,
        snapshotId: acquisition.snapshot?.id || null,
        acquisitionId: acquisition.id
      })
    };
  }

  if (action === 'verify') {
    const verification = universes.verifySnapshot(values['snapshot-id']);
    return {
      data: verification,
      desiredExitCode: verification.matches ? 0 : 2,
      appHash: universeHash({
        definitionId: verification.definition.id,
        snapshotId: verification.snapshotId
      })
    };
  }

  throw new ServiceError(400, 'UNSUPPORTED_UNIVERSE_ACTION', `Unsupported universe action: ${action}`);
}

module.exports = {
  acquisitionMarkdown,
  compactDefinition,
  executeUniverse,
  universeHash
};

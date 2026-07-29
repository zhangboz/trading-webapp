'use strict';

const { hashObject } = require('./experimentSpec');
const { benchmarkVerdict } = require('./panelExperimentEngine');

function percent(value, digits = 1) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : 'Unavailable';
}

function number(value, digits = 2) {
  return Number.isFinite(value) ? value.toFixed(digits) : 'Unavailable';
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function warningSummary(warnings) {
  const counts = new Map();
  for (const warning of warnings || []) {
    const current = counts.get(warning.code) || {
      code: warning.code,
      message: warning.message,
      count: 0
    };
    current.count += 1;
    counts.set(warning.code, current);
  }
  return [...counts.values()].sort((left, right) => right.count - left.count
    || left.code.localeCompare(right.code));
}

function panelConclusion(panel, periodLabel) {
  const excess = panel?.categoryBalancedMedianExcessReturn;
  const breadth = panel?.benchmarkWinCount;
  const members = panel?.memberCount;
  if (!Number.isFinite(excess)) {
    return `${periodLabel} panel evidence is unavailable.`;
  }
  const verb = excess > 0 ? 'outperformed' : excess < 0 ? 'underperformed' : 'matched';
  return `${periodLabel} category-balanced member evidence ${verb} buy-and-hold by ${percent(Math.abs(excess))}; ${breadth} of ${members} members beat their own benchmark.`;
}

function createPanelExperimentDigest(spec, result) {
  if (!spec || spec.contract !== 'PanelWalkForwardSpec') {
    throw new TypeError('A PanelWalkForwardSpec is required');
  }
  if (!result || result.contract !== 'PanelExperimentResult') {
    throw new TypeError('A PanelExperimentResult is required');
  }
  const selectionScore = result.costComparison?.selection?.categoryBalancedMedianExcessReturn;
  const conservativeScore = result.costComparison?.conservative?.categoryBalancedMedianExcessReturn;
  return {
    contract: 'PanelExperimentDigest',
    version: 1,
    experimentSpecId: spec.id,
    experimentSpecHash: spec.hash,
    resultHash: result.resultHash,
    hypothesis: spec.hypothesis,
    decisionRule: spec.decisionRule,
    conclusion: panelConclusion(result.lockedTest.panel, 'Locked-test'),
    interpretation: 'Every summary is cross-sectional evidence from separate member backtests, not a portfolio return or investment recommendation.',
    selectedParameters: result.selected.parameters,
    parameterStability: {
      foldCount: spec.workload.foldCount,
      uniqueSelections: result.parameterStability.uniqueSelections,
      dominantShare: result.parameterStability.dominantShare,
      selections: result.parameterStability.selections
    },
    outOfSample: {
      conclusion: panelConclusion(result.outOfSample.panel, 'Stitched out-of-sample'),
      panel: result.outOfSample.panel,
      categories: result.outOfSample.categories,
      members: result.outOfSample.members.map(member => ({
        symbol: member.symbol,
        category: member.category,
        metrics: member.metrics,
        benchmarkVerdict: member.benchmarkVerdict,
        foldCount: member.foldCount,
        evidenceHash: member.evidenceHash
      }))
    },
    lockedTest: {
      conclusion: panelConclusion(result.lockedTest.panel, 'Locked-test'),
      data: result.lockedTest.data,
      panel: result.lockedTest.panel,
      categories: result.lockedTest.categories,
      members: result.lockedTest.members,
      conservative: result.lockedTest.conservative
    },
    costSensitivity: result.costComparison ? {
      selection: result.costComparison.selection,
      conservative: result.costComparison.conservative,
      categoryBalancedMedianExcessReturnChange:
        Number.isFinite(selectionScore) && Number.isFinite(conservativeScore)
          ? conservativeScore - selectionScore
          : null,
      lockedSelection: result.lockedTest.panel,
      lockedConservative: result.lockedTest.conservative?.panel || null,
      lockedCategoryBalancedMedianExcessReturnChange:
        Number.isFinite(result.lockedTest.panel.categoryBalancedMedianExcessReturn)
          && Number.isFinite(result.lockedTest.conservative?.panel?.categoryBalancedMedianExcessReturn)
          ? result.lockedTest.conservative.panel.categoryBalancedMedianExcessReturn
            - result.lockedTest.panel.categoryBalancedMedianExcessReturn
          : null
    } : null,
    provenance: {
      strategy: spec.strategy,
      universe: {
        id: spec.universe.definitionId || spec.universe.id,
        definitionHash: spec.universe.definitionHash || null,
        snapshotId: spec.universe.snapshotId || null,
        hash: spec.universe.hash,
        label: spec.universe.label,
        provider: spec.universe.provider || null,
        members: spec.universe.members.map(member => ({
          symbol: member.symbol,
          category: member.category,
          snapshotId: member.snapshotId,
          snapshotHash: member.hash,
          provenance: member.provenance
        }))
      },
      commonSessions: spec.commonSessions,
      executionProfiles: spec.executionProfiles,
      supportSeries: spec.supportSeries,
      cashProxy: spec.cashProxy
    },
    cautions: warningSummary(result.warnings)
  };
}

function panelHeatmap(result) {
  if (!result || result.contract !== 'PanelExperimentResult') {
    throw new TypeError('A PanelExperimentResult is required');
  }
  const columns = [
    ...result.folds.map(fold => ({
      id: `fold-${fold.fold}`,
      label: `Fold ${fold.fold}`,
      kind: 'validation'
    })),
    { id: 'locked-test', label: 'Locked test', kind: 'locked-test' }
  ];
  const members = result.lockedTest.members.map(item => ({
    symbol: item.symbol,
    category: item.category
  }));
  const rows = members.map(member => {
    const cells = result.folds.map(fold => {
      const evidence = fold.validation.members.find(item => item.symbol === member.symbol);
      const excessReturn = evidence?.metrics.excessReturn ?? null;
      return {
        columnId: `fold-${fold.fold}`,
        fold: fold.fold,
        excessReturn,
        benchmarkVerdict: benchmarkVerdict(excessReturn)
      };
    });
    const locked = result.lockedTest.members.find(item => item.symbol === member.symbol);
    cells.push({
      columnId: 'locked-test',
      fold: null,
      excessReturn: locked?.metrics.excessReturn ?? null,
      benchmarkVerdict: benchmarkVerdict(locked?.metrics.excessReturn)
    });
    return { ...member, cells };
  });
  return {
    contract: 'PanelExperimentHeatmap',
    version: 1,
    metric: 'member excess return versus its own buy-and-hold benchmark',
    interpretation: 'Cells are independent member results and are not portfolio contributions.',
    columns,
    rows
  };
}

function markdownReport(digest, heatmap) {
  const locked = digest.lockedTest.panel;
  const outOfSample = digest.outOfSample.panel;
  const lines = [
    `# Cross-asset panel study`,
    '',
    digest.conclusion,
    '',
    '> Panel medians and breadth summarize separate member backtests. They are not portfolio returns or investment recommendations.',
    '',
    '## Research protocol',
    '',
    `- Hypothesis: ${digest.hypothesis}`,
    `- Decision rule: ${digest.decisionRule}`,
    `- Selected parameters: \`${JSON.stringify(digest.selectedParameters)}\``,
    `- Parameter stability: ${percent(digest.parameterStability.dominantShare)} dominant share across ${digest.parameterStability.foldCount} folds`,
    '',
    '## Headline evidence',
    '',
    '| Period | Category-balanced median excess | Benchmark breadth | Median drawdown | Worst drawdown | Median Sharpe |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    `| Stitched OOS | ${percent(outOfSample.categoryBalancedMedianExcessReturn)} | ${outOfSample.benchmarkWinCount}/${outOfSample.memberCount} | ${percent(outOfSample.medianMaximumDrawdown)} | ${percent(outOfSample.worstMaximumDrawdown)} | ${number(outOfSample.medianSharpeRatio)} |`,
    `| Locked test | ${percent(locked.categoryBalancedMedianExcessReturn)} | ${locked.benchmarkWinCount}/${locked.memberCount} | ${percent(locked.medianMaximumDrawdown)} | ${percent(locked.worstMaximumDrawdown)} | ${number(locked.medianSharpeRatio)} |`,
    '',
    '## Locked test by category',
    '',
    '| Category | Members | Median excess | Wins | Median drawdown | Median Sharpe |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...digest.lockedTest.categories.map(category =>
      `| ${category.category} | ${category.memberCount} | ${percent(category.medianExcessReturn)} | ${category.benchmarkWinCount}/${category.memberCount} | ${percent(category.medianMaximumDrawdown)} | ${number(category.medianSharpeRatio)} |`
    ),
    '',
    '## Locked test by member',
    '',
    '| Symbol | Category | Return | Benchmark | Excess | Drawdown | Sharpe | Verdict |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |',
    ...digest.lockedTest.members.map(member =>
      `| ${member.symbol} | ${member.category} | ${percent(member.metrics.totalReturn)} | ${percent(member.metrics.buyAndHoldReturn)} | ${percent(member.metrics.excessReturn)} | ${percent(member.metrics.maximumDrawdown)} | ${number(member.metrics.sharpeRatio)} | ${member.benchmarkVerdict} |`
    ),
    ...(digest.costSensitivity ? [
      '',
      '## Conservative cost stress',
      '',
      `- Stitched OOS category-balanced median excess: ${percent(digest.costSensitivity.conservative.categoryBalancedMedianExcessReturn)} (${percent(digest.costSensitivity.categoryBalancedMedianExcessReturnChange)} change from selection costs)`,
      `- Locked category-balanced median excess: ${percent(digest.costSensitivity.lockedConservative?.categoryBalancedMedianExcessReturn)} (${percent(digest.costSensitivity.lockedCategoryBalancedMedianExcessReturnChange)} change from selection costs)`
    ] : []),
    '',
    '## Validation heatmap data',
    '',
    `The report contains ${heatmap.rows.length} member rows across ${heatmap.columns.length} validation/locked columns.`,
    '',
    '## Cautions',
    '',
    ...digest.cautions.map(item => `- **${item.code}** (${item.count}): ${item.message}`),
    '',
    '## Evidence identity',
    '',
    `- Strategy: ${digest.provenance.strategy.id} v${digest.provenance.strategy.version} (\`${digest.provenance.strategy.contentHash}\`)`,
    `- Universe: ${digest.provenance.universe.id || 'unnamed'} (\`${digest.provenance.universe.hash}\`)`,
    `- Spec: \`${digest.experimentSpecHash}\``,
    `- Result: \`${digest.resultHash}\``
  ];
  return lines.join('\n');
}

function htmlReport(digest, heatmap) {
  const locked = digest.lockedTest.panel;
  const outOfSample = digest.outOfSample.panel;
  const categoryRows = digest.lockedTest.categories.map(category => `
    <tr>
      <td>${escapeHtml(category.category)}</td>
      <td>${category.memberCount}</td>
      <td>${percent(category.medianExcessReturn)}</td>
      <td>${category.benchmarkWinCount}/${category.memberCount}</td>
      <td>${percent(category.medianMaximumDrawdown)}</td>
      <td>${number(category.medianSharpeRatio)}</td>
    </tr>`).join('');
  const memberRows = digest.lockedTest.members.map(member => `
    <tr>
      <td>${escapeHtml(member.symbol)}</td>
      <td>${escapeHtml(member.category)}</td>
      <td>${percent(member.metrics.totalReturn)}</td>
      <td>${percent(member.metrics.buyAndHoldReturn)}</td>
      <td>${percent(member.metrics.excessReturn)}</td>
      <td>${percent(member.metrics.maximumDrawdown)}</td>
      <td>${number(member.metrics.sharpeRatio)}</td>
      <td>${escapeHtml(member.benchmarkVerdict)}</td>
    </tr>`).join('');
  const heatmapHead = heatmap.columns.map(column => `<th>${escapeHtml(column.label)}</th>`).join('');
  const heatmapRows = heatmap.rows.map(row => `
    <tr>
      <td>${escapeHtml(row.symbol)}</td>
      <td>${escapeHtml(row.category)}</td>
      ${row.cells.map(cell => `<td class="${cell.benchmarkVerdict}">${percent(cell.excessReturn)}</td>`).join('')}
    </tr>`).join('');
  const cautions = digest.cautions.map(item =>
    `<li><strong>${escapeHtml(item.code)}</strong> (${item.count}): ${escapeHtml(item.message)}</li>`
  ).join('');
  const costSection = digest.costSensitivity ? `
  <h2>Conservative cost stress</h2>
  <div class="cards">
    <div class="card">Stitched OOS median excess<strong>${percent(digest.costSensitivity.conservative.categoryBalancedMedianExcessReturn)}</strong>${percent(digest.costSensitivity.categoryBalancedMedianExcessReturnChange)} change</div>
    <div class="card">Locked median excess<strong>${percent(digest.costSensitivity.lockedConservative?.categoryBalancedMedianExcessReturn)}</strong>${percent(digest.costSensitivity.lockedCategoryBalancedMedianExcessReturnChange)} change</div>
  </div>` : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Cross-asset panel study</title>
  <style>
    :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; background: #08111f; color: #e6edf7; }
    body { max-width: 1180px; margin: 0 auto; padding: 32px 20px 64px; line-height: 1.5; }
    h1, h2 { letter-spacing: -.025em; }
    .conclusion { font-size: 1.25rem; color: #f8fbff; }
    .caution { border: 1px solid #40516b; border-radius: 10px; padding: 12px 16px; background: #101c2e; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit,minmax(220px,1fr)); gap: 12px; }
    .card { border: 1px solid #253653; border-radius: 12px; padding: 16px; background: #0d192b; }
    .card strong { display: block; font-size: 1.4rem; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
    th, td { text-align: left; border-bottom: 1px solid #253653; padding: 9px 10px; white-space: nowrap; }
    th { color: #aebed6; }
    td.beat { background: #123c30; }
    td.underperformed { background: #47252b; }
    td.matched { background: #3a3520; }
    code { overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <h1>Cross-asset panel study</h1>
  <p class="conclusion">${escapeHtml(digest.conclusion)}</p>
  <p class="caution">Panel medians and breadth summarize separate member backtests. They are not portfolio returns or investment recommendations.</p>
  <h2>Research protocol</h2>
  <p><strong>Hypothesis:</strong> ${escapeHtml(digest.hypothesis)}</p>
  <p><strong>Decision rule:</strong> ${escapeHtml(digest.decisionRule)}</p>
  <p><strong>Selected parameters:</strong> <code>${escapeHtml(JSON.stringify(digest.selectedParameters))}</code></p>
  <div class="cards">
    <div class="card">Stitched OOS median excess<strong>${percent(outOfSample.categoryBalancedMedianExcessReturn)}</strong>${outOfSample.benchmarkWinCount}/${outOfSample.memberCount} member wins</div>
    <div class="card">Locked median excess<strong>${percent(locked.categoryBalancedMedianExcessReturn)}</strong>${locked.benchmarkWinCount}/${locked.memberCount} member wins</div>
    <div class="card">Locked median drawdown<strong>${percent(locked.medianMaximumDrawdown)}</strong>Worst ${percent(locked.worstMaximumDrawdown)}</div>
    <div class="card">Parameter stability<strong>${percent(digest.parameterStability.dominantShare)}</strong>${digest.parameterStability.uniqueSelections} unique selections</div>
  </div>
  <h2>Locked test by category</h2>
  <div class="table-wrap"><table><thead><tr><th>Category</th><th>Members</th><th>Median excess</th><th>Wins</th><th>Median drawdown</th><th>Median Sharpe</th></tr></thead><tbody>${categoryRows}</tbody></table></div>
  <h2>Locked test by member</h2>
  <div class="table-wrap"><table><thead><tr><th>Symbol</th><th>Category</th><th>Return</th><th>Benchmark</th><th>Excess</th><th>Drawdown</th><th>Sharpe</th><th>Verdict</th></tr></thead><tbody>${memberRows}</tbody></table></div>
  ${costSection}
  <h2>Validation excess-return heatmap</h2>
  <div class="table-wrap"><table><thead><tr><th>Symbol</th><th>Category</th>${heatmapHead}</tr></thead><tbody>${heatmapRows}</tbody></table></div>
  <h2>Cautions</h2>
  <ul>${cautions}</ul>
  <h2>Evidence identity</h2>
  <p>Universe <code>${escapeHtml(digest.provenance.universe.hash)}</code><br>Spec <code>${escapeHtml(digest.experimentSpecHash)}</code><br>Result <code>${escapeHtml(digest.resultHash)}</code></p>
</body>
</html>`;
}

function buildPanelExperimentReport(spec, result) {
  const digest = createPanelExperimentDigest(spec, result);
  const heatmap = panelHeatmap(result);
  const identity = {
    contract: 'PanelExperimentReport',
    version: 1,
    experimentSpecId: spec.id,
    experimentSpecHash: spec.hash,
    resultHash: result.resultHash,
    digest,
    heatmap
  };
  return {
    ...identity,
    reportHash: hashObject(identity),
    markdown: markdownReport(digest, heatmap),
    html: htmlReport(digest, heatmap)
  };
}

module.exports = {
  buildPanelExperimentReport,
  createPanelExperimentDigest,
  htmlReport,
  markdownReport,
  panelConclusion,
  panelHeatmap,
  warningSummary
};

'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { runExperiment } = require('./experimentEngine');

const cancellationFlag = new Int32Array(workerData.cancellationFlag);

try {
  const result = runExperiment({
    spec: workerData.spec,
    compiled: workerData.compiled,
    bars: workerData.bars,
    shouldCancel: () => Atomics.load(cancellationFlag, 0) === 1,
    onProgress: progress => parentPort.postMessage({ type: 'progress', progress }),
    onEvaluation: evaluation => parentPort.postMessage({ type: 'evaluation', evaluation })
  });
  parentPort.postMessage({ type: 'result', result });
} catch (error) {
  parentPort.postMessage({
    type: 'error',
    error: {
      code: error.apiCode || error.code || 'EXPERIMENT_EXECUTION_FAILED',
      message: error.message || 'Experiment execution failed',
      details: error.details || null,
      stack: error.stack || null
    }
  });
}

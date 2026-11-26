import assert from 'node:assert/strict';
import test from 'node:test';
import { loadArkTS } from './load-arkts.mjs';

function fixture(files = new Map()) {
  const f = { files, added: [], removed: [], errors: [] };
  const { AppExitDiagnostics } = loadArkTS('entry/src/main/ets/services/AppExitDiagnostics.ets', {
    '@kit.PerformanceAnalysisKit': { hiAppEvent: {
      domain: { OS: 'OS' }, event: { APP_KILLED: 'APP_KILLED' },
      addWatcher(watcher) {
        if (f.addError) throw f.addError;
        f.added.push(watcher); return f.nullHolder ? null : {};
      },
      removeWatcher(watcher) { f.removed.push(watcher); if (f.removeError) throw f.removeError; }
    } },
    '@kit.CoreFileKit': { fileIo: {
      statSync(path) { if (!files.has(path)) throw Error('absent'); return { size: files.get(path).length }; },
      readTextSync(path) { return files.get(path); }
    } },
    './LocalDiagnostics': {
      writeAtomicText(path, text) { files.set(path, text); },
      recordLifecycle(...args) { f.errors.push(args); }
    }
  });
  f.manager = new AppExitDiagnostics();
  f.deliver = (params, domain = 'OS', name = 'APP_KILLED') => f.added.at(-1).onReceive(domain,
    [{ name, appEventInfos: [{ domain, name, eventType: 2, params }] }]);
  f.records = () => (files.get('/test/app-exit-events.txt') ?? '').trim().split('\n').filter(Boolean).map(JSON.parse);
  return f;
}

test('extracts documented APP_KILLED detail JSON without retaining identities or raw messages', () => {
  const f = fixture(); f.manager.start('/test', {});
  f.deliver({ time: 1700000000000, reason: 'ResourceLeak(FDLeak)', app_running_unique_id: 'SECRET_RUN',
    foreground: false, bundle_version: 'SECRET_VERSION', last_exit_detail_info: JSON.stringify({
      pid: '123', rss: '456', pss: '234', timestamp: '1700000000000', process_name: 'SECRET_PROCESS',
      uid: 'SECRET_UID', exit_msg: 'SECRET_MESSAGE', kill_reason: 'ResourceLeak(FDLeak)'
    }) });
  assert.deepEqual(f.records(), [{ timestamp: 1700000000000, pid: 123, rss: 456, pss: 234,
    exitSubReason: -1, reason: 'ResourceLeak(FDLeak)' }]);
  assert.ok(!f.files.get('/test/app-exit-events.txt').includes('SECRET'));
  assert.deepEqual(JSON.parse(JSON.stringify(f.added[0].appEventFilters)), [{ domain: 'OS', names: ['APP_KILLED'] }]);
});

test('launch detail preserves numeric evidence and allowlisted killReason but never infers from reason 2', () => {
  const f = fixture(); f.manager.start('/test', { lastExitReason: 2, lastExitDetailInfo: {
    timestamp: 1700000000000, pid: 123, rss: 456, pss: 234, exitSubReason: 112,
    killReason: 'private-reason@example.test', exitMsg: 'ResourceLeak:Fd Leak SECRET', uid: 999,
    processName: 'SECRET_PROCESS'
  } });
  assert.deepEqual(f.records(), [{ timestamp: 1700000000000, pid: 123, rss: 456, pss: 234,
    exitSubReason: 112, reason: 'Unknown' }]);
});

test('preserves documented I/O, freeze, crash and resource-control categories exactly', () => {
  const f = fixture(); f.manager.start('/test', {});
  const reasons = ['ResourceLeak(CES)', 'AppInputBlock', 'LifecycleTimeout', 'JsError', 'CppCrash',
    'RSPixelMapFdOverLimit', 'CPUHighloadNotify', 'CPUHighloadUserRequest',
    'IllegalAudioCapturerBySuspend', 'IOHighload', 'AppFreeze', 'MaliciousContinuousTaskActive',
    'RsDataOverflow', 'HighTemperature', 'TransientTaskTimeout'];
  reasons.forEach((reason, time) => f.deliver({ time, reason }));
  assert.deepEqual(f.records().map(record => record.reason), reasons);
});

test('rejects unsafe numeric coercions and unknown reason text while handling old and malformed events', () => {
  const f = fixture(); f.manager.start('/test', {});
  f.deliver({ time: 'PRIVATE', reason: 'ResourceLeak(FDLeak) PRIVATE', last_exit_detail_info: JSON.stringify({
    timestamp: '0x123', pid: '123\nSECRET', rss: 9007199254740992, pss: '1e5', kill_reason: 'UNKNOWN SECRET'
  }) });
  assert.deepEqual(f.records()[0], { timestamp: -1, pid: -1, rss: -1, pss: -1, exitSubReason: -1, reason: 'Unknown' });
  f.deliver({ time: 1700000000001, reason: 'LowMemoryKill' });
  f.deliver({ time: 1700000000002, reason: 'OomKiller', last_exit_detail_info: '{not json SECRET' });
  f.deliver({ reason: 'new unknown reason', last_exit_detail_info: JSON.stringify({ timestamp: '1700000000003', kill_reason: 'UserRequest' }) });
  assert.equal(f.records()[1].reason, 'LowMemoryKill');
  assert.equal(f.records()[2].reason, 'OomKiller');
  assert.equal(f.records()[3].reason, 'UserRequest');
  assert.equal(f.records()[3].timestamp, 1700000000003);
  assert.equal(f.errors[0][2], 'exit-detail-invalid');
  assert.ok(!JSON.stringify([...f.files.values(), f.errors]).includes('SECRET'));
});

test('registers once, removes on destroy and ignores queued old callbacks', () => {
  const f = fixture(); f.manager.start('/test', {}); f.manager.start('/test', {});
  assert.equal(f.added.length, 1);
  f.deliver({ time: 1, reason: 'LowMemoryKill' }, 'PRIVATE');
  f.deliver({ time: 2, reason: 'LowMemoryKill' }, 'OS', 'OTHER');
  assert.equal(f.records().length, 0);
  f.manager.stop(); f.manager.stop();
  assert.equal(f.removed.length, 1);
  f.deliver({ time: 3, reason: 'LowMemoryKill' });
  assert.equal(f.records().length, 0);
});

test('deduplicates persisted redacted events across relaunch and caps storage at 32 records', () => {
  const f = fixture(); f.manager.start('/test', {});
  for (let time = 1; time <= 40; time++) f.deliver({ time, reason: 'LowMemoryKill' });
  f.deliver({ time: 40, reason: 'LowMemoryKill' });
  assert.equal(f.records().length, 32);
  assert.equal(f.records()[0].timestamp, 9);
  const next = fixture(f.files); next.manager.start('/test', {});
  next.deliver({ time: 40, reason: 'LowMemoryKill' });
  assert.equal(next.records().length, 32);
  assert.equal(next.records()[0].timestamp, 9);
});

test('watcher failures are best effort with numeric-only error codes and retryable registration', () => {
  const f = fixture(); f.addError = { code: 401, message: 'SECRET' };
  assert.doesNotThrow(() => f.manager.start('/test', {}));
  assert.equal(f.errors[0].at(-1), 401);
  f.addError = undefined; f.nullHolder = true; f.manager.start('/test', {});
  assert.equal(f.errors[1].at(-1), -1);
  f.nullHolder = false; f.manager.start('/test', {});
  f.removeError = { code: 'SECRET', message: 'SECRET' }; f.manager.stop();
  assert.equal(f.errors[2].at(-1), -1);
  assert.ok(!JSON.stringify(f.errors).includes('SECRET'));
});

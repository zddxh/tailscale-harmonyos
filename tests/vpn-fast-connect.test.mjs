import assert from 'node:assert/strict';
import test from 'node:test';
import { loadArkTS } from './load-arkts.mjs';
import { isFreshVpnConfig } from '../entry/src/main/ets/services/VpnConfigHandoff.ts';

const config = '100.87.253.122|fd7a:115c:a1e0::1234|10.0.0.0/8,::/0|true';
function fixture() {
  const f = { calls: [], statuses: [], prepared: 'OK', dns: 'OK', snapshots: 'OK | state=Running | tun=true' };
  const native = {
    backendPrepareVpn() { f.calls.push('prepare'); return f.prepared; },
    backendStart() { f.calls.push('temporary-start'); return 'OK'; },
    async backendVpnConfigAsync() { return config; },
    backendRestartWithTun() { f.calls.push('tun-start'); return 'OK'; },
    async backendSnapshot() { return JSON.stringify({ status: f.snapshots }); },
    tunFdProbe() { return 'OK'; },
    async backendStopAsync() { f.calls.push('stop'); return 'OK'; },
    async backendArmMagicDNSProbeAsync() {},
    async backendPeerProbeAsync() { return 'OK'; }
  };
  const { default: Extension } = loadArkTS('entry/src/main/ets/vpnextensionability/TailscaleVpnExtensionAbility.ets', {
    '@kit.NetworkKit': { VpnExtensionAbility: class { context = { filesDir: '/test' }; }, vpnExtension: {} },
    '@kit.BasicServicesKit': { deviceInfo: { marketName: 'test' } },
    '@kit.PerformanceAnalysisKit': { hilog: { info() {}, error() {} } },
    '@kit.IPCKit': {},
    'libtailscale_ohos.so': { default: native },
    '../services/PhysicalDNS': { PhysicalDNS: class { async start(cb) { f.calls.push('dns'); cb(f.dns); } stop() {} } },
    '../services/VpnConfigHandoff': { isFreshVpnConfig },
    '../services/LocalDiagnostics': { recordLifecycle() {}, writeAtomicText(path, value) { f.statuses.push(value); } }
  }, { Date: { now: () => 100000 }, setInterval() { return 1; }, clearInterval() {} });
  f.extension = new Extension();
  f.extension.vpnConnection = {
    async destroy() { f.calls.push('destroy-tun'); },
    async create() { f.calls.push('create-tun'); return 42; }
  };
  f.want = { parameters: { tailscaleVpnConfig: config, tailscaleVpnConfigAtMs: 99999 } };
  return f;
}

test('a recent authenticated configuration starts only the final TUN core', async () => {
  const f = fixture(); await f.extension.createProbeTun(f.want);
  assert.deepEqual(f.calls.slice(0, 5), ['prepare', 'dns', 'destroy-tun', 'create-tun', 'tun-start']);
  assert.ok(!f.calls.includes('temporary-start'));
  assert.ok(f.statuses.some(s => s.includes('state=Running') && s.includes('tun=true')));
});

test('missing or invalid handoff keeps the normal restoration path', async () => {
  for (const want of [{}, { parameters: { tailscaleVpnConfig: 'bad', tailscaleVpnConfigAtMs: 99999 } }]) {
    const f = fixture(); await f.extension.createProbeTun(want);
    assert.ok(f.calls.includes('temporary-start')); assert.ok(!f.calls.includes('prepare'));
  }
});

test('BUSY never creates, destroys, or stops another owner even during destruction', async () => {
  const f = fixture(); f.prepared = 'BUSY | backend owned by another process';
  await f.extension.createProbeTun(f.want); f.extension.onDestroy();
  assert.deepEqual(f.calls, ['prepare']);
});

test('failed physical DNS releases prepared ownership without starting a core', async () => {
  const f = fixture(); f.dns = 'FAILED | physical DNS';
  await f.extension.createProbeTun(f.want);
  assert.deepEqual(f.calls, ['prepare', 'dns', 'stop', 'destroy-tun']);
  assert.ok(!f.statuses.some(s => s.includes('state=Running')));
});

test('invalid, stale, future, non-tailnet and malformed route handoffs are rejected', () => {
  assert.equal(isFreshVpnConfig(config, 99999, 100000), true);
  for (const bad of [config.replace('100.87', '192.168'), config.replace('::1234', ':::1234'),
    config.replace('10.0.0.0/8', '10.0.0.0/33'), config.replace('::/0', '::/129'), config + '|extra']) {
    assert.equal(isFreshVpnConfig(bad, 99999, 100000), false, bad);
  }
  for (const stamp of [0, NaN, Infinity, 69999, 100001]) assert.equal(isFreshVpnConfig(config, stamp, 100000), false);
});

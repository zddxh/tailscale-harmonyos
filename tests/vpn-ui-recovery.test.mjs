import assert from 'node:assert/strict';
import test from 'node:test';
import { loadArkTS } from './load-arkts.mjs';
import { inspectVpnStatus } from '../entry/src/main/ets/services/VpnStatusPolicy.ts';

function fixture() {
  const f = { now: 100000, status: '', calls: [], timers: new Map(), nextTimer: 0,
    ownerResult: 'OK | state=Running | tun=false', events: [], stopError: false, dnsWait: undefined };
  const native = {
    backendStart() { f.calls.push('acquire'); return f.ownerResult; },
    async backendVpnConfigAsync() { f.calls.push('config'); return '{}'; },
    async backendMagicDNSProbeURLAsync() { f.now += f.magicDelayMs ?? 0; return 'SKIPPED'; },
    async backendStopAsync() { f.calls.push('release'); return 'OK'; },
    async backendSnapshot() { throw Error('foreign owner must not be queried through local core'); }
  };
  const { BridgeStatus } = loadArkTS('entry/src/main/ets/components/BridgeStatus.ets', {
    'libtailscale_ohos.so': { default: native },
    '../services/PhysicalDNS': { PhysicalDNS: class { async start() { await f.dnsWait; } stop() {} } },
    '../services/VpnStatusPolicy': { inspectVpnStatus },
    '../services/LocalDiagnostics': { recordLifecycle(...args) { f.events.push(args[2]); } },
    '../services/VpnExtensionBinding': { vpnExtensionBinding: { allowNewConnection() {}, beforeManualStop() {} } },
    '@kit.AbilityKit': {},
    '@kit.BasicServicesKit': { deviceInfo: { marketName: 'test', productModel: 'test' } },
    '@kit.CoreFileKit': { fileIo: { accessSync() { return true; }, readTextSync() { return f.status; } } },
    '@kit.PerformanceAnalysisKit': { hilog: { error() {}, info() {} } },
    '@kit.ArkUI': {},
    '@kit.UIDesignKit': {},
    '@kit.NetworkKit': { vpnExtension: {
      async startVpnExtensionAbility(want) { f.calls.push('vpn-start'); f.want = want; },
      async stopVpnExtensionAbility() { f.calls.push('vpn-stop'); if (f.stopError) throw { code: 1 }; await f.stopWait; }
    } }
  }, {
    Date: { now: () => f.now }, Scroller: class {}, $r: key => key,
    setTimeout(callback, delay) { const id = ++f.nextTimer; f.timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { f.timers.delete(id); },
    setInterval() { return 1; }, clearInterval() {}
  }, source => {
    // Execute the production controller methods and field defaults verbatim.
    // Only ArkUI rendering DSL/decorators are removed for the host runtime.
    const boundary = source.indexOf('  @Builder');
    assert.ok(boundary > 0, 'component rendering boundary must exist');
    return source.slice(0, boundary).replace('@Component\nexport struct BridgeStatus',
      'export class BridgeStatus').replaceAll('@State ', '') + '\n}';
  });
  f.ui = new BridgeStatus();
  f.ui.getUIContext = () => ({ getHostContext: () => ({ filesDir: '/test' }) });
  f.destroyed = () => { f.status = `VPN extension destroyed | heartbeatMs=${f.now}`; };
  return f;
}

test('a warm UI restores exclusive core ownership before reconnecting after explicit destruction', async () => {
  const f = fixture();
  f.ui.vpnStatus = 'OK | state=Running | tun=true';
  f.destroyed();
  assert.equal(f.ui.refreshVpnProbeStatus(), false);
  assert.equal(f.ui.vpnBackendNeedsRestore, true);
  assert.equal(f.ui.vpnStatusUncertain, false);
  await f.ui.startVpnProbe();
  assert.deepEqual(f.calls, ['acquire', 'config', 'release', 'vpn-start']);
  assert.equal(f.ui.vpnBackendNeedsRestore, false);
});

test('BUSY during restoration retains the restore requirement and explicit disconnect state', async () => {
  const f = fixture(); f.destroyed(); f.ui.refreshVpnProbeStatus();
  f.ownerResult = 'BUSY | backend owned by another process';
  f.ui.connectInProgress = true;
  await f.ui.startVpnProbe();
  assert.deepEqual(f.calls, ['acquire']);
  assert.equal(f.ui.vpnBackendNeedsRestore, true);
  assert.equal(f.ui.vpnStatusUncertain, true);
  assert.equal(f.ui.connectInProgress, false);
  assert.equal(f.ui.hasActiveVpnSession(), true);
  assert.equal(f.ui.isConnected(), false);
  for (const terminal of ['VPN extension destroyed', 'FAILED | VPN startup | code=1']) {
    f.status = `${terminal} | heartbeatMs=${f.now}`;
    f.ui.refreshVpnProbeStatus();
    assert.equal(f.ui.vpnStatusUncertain, true, terminal);
    assert.equal(f.ui.backendOwnedElsewhere, true, terminal);
    assert.equal(f.ui.hasActiveVpnSession(), true, terminal);
  }
  f.now += 10001;
  f.ownerResult = 'OK | state=Running | tun=false';
  await f.ui.startBackend();
  assert.equal(f.ui.vpnBackendNeedsRestore, false);
  assert.equal(f.ui.vpnStatusUncertain, false);
});

test('a new explicit destruction after BUSY still ends the uncertain session', async () => {
  const f = fixture(); f.destroyed(); f.ui.refreshVpnProbeStatus();
  f.ownerResult = 'BUSY | backend owned by another process';
  await f.ui.startVpnProbe();
  f.now++; f.destroyed();
  f.ui.refreshVpnProbeStatus();
  assert.equal(f.ui.vpnStatusUncertain, false);
  assert.equal(f.ui.backendOwnedElsewhere, false);
  assert.equal(f.ui.vpnBackendNeedsRestore, true);
});

test('reappearing UI and its delayed recovery can reclaim a destroyed session despite the restore flag', async () => {
  for (const delayed of [false, true]) {
    const f = fixture(); f.destroyed(); f.ui.vpnBackendNeedsRestore = true;
    for (const method of ['loadGlowLevel', 'resetDiagnosticsMode', 'verifyNativeBridge',
      'loadAppVersion', 'startHealthPolling']) f.ui[method] = () => {};
    if (delayed) f.status = `OK | state=Running | tun=true | heartbeatMs=${f.now}`;
    f.ui.aboutToAppear();
    if (delayed) {
      // The initial status is live; destruction happens before the delayed check.
      f.now += 6000;
      f.destroyed();
      f.ui.vpnBackendNeedsRestore = true;
      const recovery = [...f.timers.values()].find(timer => timer.delay === 6000);
      assert.ok(recovery);
      recovery.callback();
    }
    await f.ui.backendStartPending;
    assert.deepEqual(f.calls, ['acquire']);
    assert.equal(f.ui.vpnBackendNeedsRestore, false);
  }
});


test('handoff carries the current prepared configuration and display accepts proven readiness immediately', async () => {
  const f = fixture();
  await f.ui.startVpnProbe();
  assert.equal(f.want.parameters.tailscaleVpnConfig, '{}');
  assert.equal(f.want.parameters.tailscaleVpnConfigAtMs, f.now);
  f.ui.connectInProgress = true;
  f.ui.connectionStartedAtMs = f.now;
  f.status = `OK | state=Running | tun=true | heartbeatMs=${f.now}`;
  f.ui.refreshVpnProbeStatus();
  assert.equal(f.ui.connectInProgress, false);
  assert.equal(f.ui.isConnected(), true);
  assert.equal(f.timers.size, 0);
});


test('confirmed stop is visible while management core prepares, without pretending a pending stop succeeded', async () => {
  const f = fixture(); let finishStop;
  f.stopWait = new Promise(resolve => { finishStop = resolve; });
  f.dnsWait = new Promise(() => {});
  f.ui.backendReady = true;
  f.ui.hasAuthenticatedSession = true;
  f.ui.peers = [{ name: 'existing peer' }];
  f.ui.vpnStatus = 'OK | state=Running | tun=true';
  f.ui.stopVpnProbe();
  assert.equal(f.ui.vpnStopConfirmed, false);
  assert.equal(f.ui.isConnected(), true);
  finishStop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.ui.connectionTitle(), 'app.string.connection_disconnected');
  assert.equal(f.ui.connectionDescription(), 'app.string.description_disconnected');
  assert.equal(f.ui.isBackendLoading(), true, 'reconnect remains gated on management readiness');
  assert.equal(f.ui.devicesLoading, false, 'existing peer list is retained during background preparation');
  assert.equal(f.ui.shouldShowDevicesLoading(), false, 'HomeContent renders retained peers, not the loading panel');
  assert.equal(f.ui.peers.length, 1);
  assert.ok(f.events.includes('stop-success'));
  assert.equal(f.ui.vpnStopPending, false);
});

test('rejected system stop retains an uncertain active session and never claims disconnected', async () => {
  const f = fixture(); f.stopError = true; f.ui.backendReady = true;
  f.ui.vpnStatus = 'OK | state=Running | tun=true';
  f.ui.stopVpnProbe(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.ui.vpnStopConfirmed, false);
  assert.equal(f.ui.hasActiveVpnSession(), true);
  assert.notEqual(f.ui.connectionTitle(), 'app.string.connection_disconnected');
  assert.equal(f.ui.connectionDescription(), '断开失败，请重试。');
  assert.deepEqual(f.calls, ['vpn-stop']);
  assert.ok(f.events.includes('stop-failed'));
});


test('configuration age includes work after acquisition rather than refreshing at handoff', async () => {
  const f = fixture(); const acquiredAt = f.now;
  f.magicDelayMs = 31000;
  await f.ui.startVpnProbe();
  assert.equal(f.want.parameters.tailscaleVpnConfigAtMs, acquiredAt);
  assert.equal(f.now - f.want.parameters.tailscaleVpnConfigAtMs, 31000);
});


test('device loading bypass is limited to confirmed stopped sessions with retained peers', () => {
  const f = fixture(); f.ui.backendReady = false; f.ui.devicesLoading = false;
  f.ui.vpnStopConfirmed = true;
  assert.equal(f.ui.shouldShowDevicesLoading(), true, 'an empty list still loads');
  f.ui.peers = [{ name: 'existing peer' }];
  assert.equal(f.ui.shouldShowDevicesLoading(), false);
  f.ui.vpnStopConfirmed = false;
  assert.equal(f.ui.shouldShowDevicesLoading(), true, 'ordinary initialization still loads');
  f.ui.vpnStopConfirmed = true; f.ui.vpnStatusUncertain = true;
  assert.equal(f.ui.shouldShowDevicesLoading(), true, 'uncertain stop does not bypass loading');
});


async function settle() { await new Promise(resolve => setImmediate(resolve)); }
async function runOwnershipRetry(f) {
  const timer = [...f.timers.entries()].find(([, value]) => value.delay === 250);
  assert.ok(timer, 'ownership release retry must be scheduled');
  f.timers.delete(timer[0]); f.now += 250; timer[1].callback(); await settle();
}

test('confirmed manual stop tolerates a short lock-release delay without displaying an active session', async () => {
  const f = fixture(); f.ui.vpnStopConfirmed = true;
  f.ownerResult = 'BUSY | backend owned by another process';
  const pending = f.ui.startBackend(); await settle();
  assert.equal(f.ui.connectionTitle(), 'app.string.connection_disconnected');
  assert.equal(f.ui.vpnStatusUncertain, false);
  await f.ui.refreshBackendStatus();
  assert.equal(f.ui.backendReady, false, 'scheduled status refresh cannot query a core before ownership is acquired');
  f.ownerResult = 'OK | backend starting';
  await runOwnershipRetry(f); await pending;
  assert.deepEqual(f.calls, ['acquire', 'acquire']);
  assert.equal(f.ui.uiOwnsBackend, true);
  assert.equal(f.ui.vpnStatusUncertain, false);
  assert.equal(f.ui.isBackendLoading(), true, 'reconnect still waits for core readiness');
});

test('persistent ownership after confirmed stop returns to conservative uncertainty within two seconds', async () => {
  const f = fixture(); f.ui.vpnStopConfirmed = true;
  f.ownerResult = 'BUSY | backend owned by another process';
  const pending = f.ui.startBackend(); await settle();
  for (let i = 0; i < 8; i++) await runOwnershipRetry(f);
  await pending;
  assert.equal(f.now, 102000);
  assert.equal(f.calls.length, 9);
  assert.equal(f.ui.vpnStatusUncertain, true);
  assert.equal(f.ui.backendOwnedElsewhere, true);
  assert.equal(f.timers.size, 0);
  assert.ok(!f.calls.includes('release'), 'never stops the current owner');
});

test('leaving the page cancels ownership retries before another native acquisition', async () => {
  const f = fixture(); f.ui.vpnStopConfirmed = true;
  f.ownerResult = 'BUSY | backend owned by another process';
  const pending = f.ui.startBackend(); await settle();
  f.ui.aboutToDisappear();
  await runOwnershipRetry(f); await pending;
  assert.deepEqual(f.calls, ['acquire']);
  assert.equal(f.ui.vpnStatusUncertain, false);
  assert.equal(f.ui.backendStartPending, undefined);
});

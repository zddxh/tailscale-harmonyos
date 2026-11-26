import { AbilityConstant } from '@kit.AbilityKit';
import { hiAppEvent } from '@kit.PerformanceAnalysisKit';
import { fileIo } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { recordLifecycle, writeAtomicText } from './LocalDiagnostics';

// Official APP_KILLED schema (API 20; detail JSON is available from API 26):
// https://developer.huawei.com/consumer/en/doc/harmonyos-guides/hiappevent-watcher-app-killed-events/
// Only exact documented categories are retained. Never persist an exit message,
// unknown reason text, process name, UID, runtime identifier or raw parameters.
const KNOWN_REASONS: string[] = [
  'LowMemoryKill', 'SwapFull', 'ResourceLeak(IonLeak)', 'ResourceLeak(GpuRsLeak)',
  'ResourceLeak(GpuLeak)', 'ResourceLeak(AshmemLeak)', 'ResourceLeak(PSSSoftLeak)',
  'ResourceLeak(PSSLeak)', 'ResourceLeak(VMALeak)', 'ResourceLeak(FDLeak)',
  'ResourceLeak(ThreadLeak)', 'ResourceLeak(KernelZoneLeak)', 'IllegalAudioRendererBySuspend',
  'PowerSaveClean', 'VrsKill', 'RssThresholdKiller', 'OomKiller', 'CpaKiller', 'KillApplication',
  'OnRemoteDied', 'Restart', 'UserRequest', 'Uninstall', 'Upgrade', 'Logout', 'PermissionUpdate',
  'aaForceStop', 'ThreadBlock6S', 'TooManyReadyThreads', 'JsHeapSleepCleanKill',
  'HardwareDecodingResourcesLimit', 'AppRecoveryNotifyAppOverLimit', 'GpuError',
  'NotAttachedToStatusBar', 'CPUHighload', 'AshmemKiller', 'GpuKiller', 'DmaKiller',
  'ThreadKiller', 'UninstallStorage', 'ResourceLeak(CES)', 'AppInputBlock', 'LifecycleTimeout',
  'JsError', 'CppCrash', 'RSPixelMapFdOverLimit', 'CPUHighloadNotify', 'CPUHighloadUserRequest',
  'IllegalAudioCapturerBySuspend', 'IOHighload', 'AppFreeze', 'MaliciousContinuousTaskActive',
  'RsDataOverflow', 'HighTemperature', 'TransientTaskTimeout'
];

interface KilledParams {
  time?: number;
  reason?: string;
  last_exit_detail_info?: string;
}

interface KilledDetail {
  timestamp?: string;
  pid?: string;
  rss?: string;
  pss?: string;
  kill_reason?: string;
}

class ExitRecord {
  timestamp: number = -1;
  pid: number = -1;
  rss: number = -1;
  pss: number = -1;
  exitSubReason: number = -1;
  reason: string = 'Unknown';
}

function safeNumber(value: number | string | undefined): number {
  if (typeof value === 'string' && !/^\d{1,16}$/.test(value)) {
    return -1;
  }
  if (typeof value !== 'number' && typeof value !== 'string') {
    return -1;
  }
  const parsed: number = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : -1;
}

function safeReason(value: string | undefined): string {
  return typeof value === 'string' && KNOWN_REASONS.includes(value) ? value : 'Unknown';
}

function sanitizeRecord(value: ExitRecord): ExitRecord {
  const record: ExitRecord = new ExitRecord();
  record.timestamp = safeNumber(value.timestamp);
  record.pid = safeNumber(value.pid);
  record.rss = safeNumber(value.rss);
  record.pss = safeNumber(value.pss);
  record.exitSubReason = safeNumber(value.exitSubReason);
  record.reason = safeReason(value.reason);
  return record;
}

export class AppExitDiagnostics {
  private filesDir: string = '';
  private watcher?: hiAppEvent.Watcher;

  start(filesDir: string, launchParam: AbilityConstant.LaunchParam): void {
    if (this.watcher !== undefined) {
      return;
    }
    this.filesDir = filesDir;
    const detail = launchParam.lastExitDetailInfo;
    if (detail !== undefined && detail !== null) {
      const record: ExitRecord = new ExitRecord();
      record.timestamp = safeNumber(detail.timestamp);
      record.pid = safeNumber(detail.pid);
      record.rss = safeNumber(detail.rss);
      record.pss = safeNumber(detail.pss);
      record.exitSubReason = safeNumber(detail.exitSubReason);
      record.reason = safeReason(detail.killReason);
      this.append(record);
    }
    const watcher: hiAppEvent.Watcher = {
      name: 'TailscaleAppExitDiagnostics',
      appEventFilters: [{ domain: hiAppEvent.domain.OS, names: [hiAppEvent.event.APP_KILLED] }],
      onReceive: (domain: string, groups: hiAppEvent.AppEventGroup[]): void => {
        if (this.watcher !== watcher || domain !== hiAppEvent.domain.OS) {
          return;
        }
        for (const group of groups) {
          if (group.name !== hiAppEvent.event.APP_KILLED) {
            continue;
          }
          for (const event of group.appEventInfos) {
            this.receive(event);
          }
        }
      }
    };
    this.watcher = watcher;
    try {
      const holder = hiAppEvent.addWatcher(watcher);
      if (holder === null || holder === undefined) {
        this.watcher = undefined;
        recordLifecycle(this.filesDir, 'ui', 'exit-watch-failed', -1, 0, 0, -1);
      }
    } catch (error) {
      this.watcher = undefined;
      this.recordError('exit-watch-failed', error as BusinessError);
    }
  }

  stop(): void {
    const watcher = this.watcher;
    this.watcher = undefined;
    if (watcher !== undefined) {
      try {
        hiAppEvent.removeWatcher(watcher);
      } catch (error) {
        this.recordError('exit-unwatch-failed', error as BusinessError);
      }
    }
  }

  private recordError(event: string, error: BusinessError): void {
    recordLifecycle(this.filesDir, 'ui', event, -1, 0, 0, safeNumber(error?.code));
  }

  private receive(event: hiAppEvent.AppEventInfo): void {
    if (event.domain !== hiAppEvent.domain.OS || event.name !== hiAppEvent.event.APP_KILLED ||
      event.params === null || typeof event.params !== 'object') {
      return;
    }
    try {
      const params = event.params as KilledParams;
      const record: ExitRecord = new ExitRecord();
      record.timestamp = safeNumber(params.time);
      record.reason = safeReason(params.reason);
      if (typeof params.last_exit_detail_info === 'string' && params.last_exit_detail_info.length <= 8192) {
        try {
          const detail = JSON.parse(params.last_exit_detail_info) as KilledDetail;
          if (detail !== null && typeof detail === 'object') {
            record.pid = safeNumber(detail.pid);
            record.rss = safeNumber(detail.rss);
            record.pss = safeNumber(detail.pss);
            if (record.timestamp < 0) {
              record.timestamp = safeNumber(detail.timestamp);
            }
            if (record.reason === 'Unknown') {
              record.reason = safeReason(detail.kill_reason);
            }
          }
        } catch (_error) {
          recordLifecycle(this.filesDir, 'ui', 'exit-detail-invalid', -1, 0, 0, -1);
        }
      }
      this.append(record);
    } catch (error) {
      this.recordError('exit-event-failed', error as BusinessError);
    }
  }

  private append(record: ExitRecord): void {
    const path: string = `${this.filesDir}/app-exit-events.txt`;
    const lines: string[] = [];
    try {
      if (fileIo.statSync(path).size <= 32768) {
        for (const line of fileIo.readTextSync(path).trim().split('\n').slice(-32)) {
          try {
            const prior = JSON.parse(line) as ExitRecord;
            if (prior !== null && typeof prior === 'object') {
              const clean: string = JSON.stringify(sanitizeRecord(prior));
              if (!lines.includes(clean)) {
                lines.push(clean);
              }
            }
          } catch (_parseError) {}
        }
      }
    } catch (_readError) {}
    const clean: string = JSON.stringify(sanitizeRecord(record));
    if (!lines.includes(clean)) {
      lines.push(clean);
    }
    writeAtomicText(path, `${lines.slice(-32).join('\n')}\n`);
  }
}

export const appExitDiagnostics: AppExitDiagnostics = new AppExitDiagnostics();

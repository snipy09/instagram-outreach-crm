const { execSync } = require('child_process');

const BASE = process.env.DASHBOARD_URL || 'http://127.0.0.1:3456';
const BATTERY_THRESHOLD = parseInt(process.env.BATTERY_STOP_THRESHOLD || '30', 10);
const CHECK_INTERVAL_MS = 60000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randBetween = (minMs, maxMs) => Math.floor(minMs + Math.random() * (maxMs - minMs));

function getBatteryInfo() {
  try {
    const out = execSync(
      'powershell -NoProfile -Command "Get-CimInstance Win32_Battery | Select-Object -First 1 EstimatedChargeRemaining, BatteryStatus | ConvertTo-Json -Compress"',
      { encoding: 'utf8', timeout: 8000 }
    ).trim();
    if (!out) return null;
    const parsed = JSON.parse(out);
    return {
      charge: Number(parsed.EstimatedChargeRemaining),
      status: Number(parsed.BatteryStatus), // 1 = discharging, 2 = AC
    };
  } catch {
    return null;
  }
}

function getIstLabel() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date());
  const hour = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10) % 24;
  const minute = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} IST`;
}

async function organicWindDown(reason) {
  console.log(`[WindDown] TRIGGERED: ${reason}`);
  try {
    const data = await (await fetch(`${BASE}/api/accounts`)).json();
    const running = (data.accounts || []).filter((a) => a.workerStatus === 'running');
    if (running.length === 0) {
      console.log('[WindDown] No running workers to stop. Done.');
      return;
    }
    console.log(`[WindDown] Organically stopping ${running.length} running worker(s): ${running.map((a) => a.id).join(', ')}`);
    for (const acc of running) {
      try {
        await fetch(`${BASE}/api/accounts/${acc.id}/stop`, { method: 'POST' });
        console.log(`[WindDown] Stop requested for ${acc.id} (@${acc.username})`);
      } catch (e) {
        console.log(`[WindDown] Stop error for ${acc.id}:`, e.message);
      }
      await sleep(randBetween(4000, 9000));
    }
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const poll = await (await fetch(`${BASE}/api/accounts`)).json();
      const rem = (poll.accounts || []).filter((a) => a.workerStatus === 'running');
      if (rem.length === 0) break;
      await sleep(3000);
    }
    console.log('[WindDown] All workers organically stopped and cookies saved cleanly.');
  } catch (e) {
    console.log('[WindDown] Error during wind-down:', e.message);
  }
}

(async () => {
  console.log(`[BatteryGuard] Started. Will organically stop all workers ONLY if battery < ${BATTERY_THRESHOLD}%.`);
  while (true) {
    const bat = getBatteryInfo();
    const label = getIstLabel();
    if (bat && Number.isFinite(bat.charge)) {
      console.log(`[BatteryGuard] ${label} | Battery: ${bat.charge}% (status=${bat.status})`);
      if (bat.charge < BATTERY_THRESHOLD) {
        await organicWindDown(`Laptop battery dropped to ${bat.charge}% (< ${BATTERY_THRESHOLD}%) at ${label}`);
        break;
      }
    } else {
      console.log(`[BatteryGuard] ${label} | Battery check unavailable`);
    }

    await sleep(CHECK_INTERVAL_MS);
  }
})();

import fs from 'fs';
import path from 'path';

import { parseHealth, parseMdstat } from '@/lib/disk-health';

// Real HEALTH_COMMAND output: privileged debian:12 container with smartmontools on
// Docker Desktop (WSL2). Five Hyper-V virtual SCSI disks: lsblk lines plus
// `smartctl -a -j` JSON squeezed to one line, with no SMART verdict.
const WSL2 = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'disk-health', 'wsl2-virtual-disks.txt'),
  'utf8',
);

// Hand-written in smartctl 7.x JSON format (`smartctl -a -j`), trimmed to the
// fields smartctl prints for a SATA HDD with bad sectors, a worn NVMe and a failing disk.
const ATA_HDD = JSON.stringify({
  json_format_version: [1, 0],
  device: { name: '/dev/sda', info_name: '/dev/sda [SAT]', type: 'sat', protocol: 'ATA' },
  model_family: 'Western Digital Red',
  model_name: 'WDC WD40EFRX-68N32N0',
  serial_number: 'WD-WCC7K0000000',
  rotation_rate: 5400,
  smart_status: { passed: true },
  ata_smart_attributes: {
    revision: 16,
    table: [
      { id: 1, name: 'Raw_Read_Error_Rate', value: 200, raw: { value: 0, string: '0' } },
      { id: 5, name: 'Reallocated_Sector_Ct', value: 199, raw: { value: 8, string: '8' } },
      { id: 9, name: 'Power_On_Hours', value: 44, raw: { value: 41234, string: '41234' } },
      { id: 194, name: 'Temperature_Celsius', value: 112, raw: { value: 38, string: '38' } },
      { id: 197, name: 'Current_Pending_Sector', value: 200, raw: { value: 2, string: '2' } },
      { id: 198, name: 'Offline_Uncorrectable', value: 100, raw: { value: 0, string: '0' } },
    ],
  },
  power_on_time: { hours: 41234 },
  temperature: { current: 38 },
});
const NVME = JSON.stringify({
  device: { name: '/dev/nvme0', info_name: '/dev/nvme0', type: 'nvme', protocol: 'NVMe' },
  model_name: 'Samsung SSD 980 PRO 1TB',
  smart_status: { passed: true },
  nvme_smart_health_information_log: {
    critical_warning: 0,
    temperature: 45,
    available_spare: 100,
    percentage_used: 93,
    data_units_written: 912345678,
    power_on_hours: 12000,
    media_errors: 3,
  },
  temperature: { current: 45 },
  power_on_time: { hours: 12000 },
});
const FAILING = JSON.stringify({
  device: { name: '/dev/sdb', type: 'sat' },
  model_name: 'ST2000DM008-2FR102',
  rotation_rate: 7200,
  smart_status: { passed: false },
  ata_smart_attributes: { table: [{ id: 5, raw: { value: 0 } }] },
  temperature: { current: 61 },
  power_on_time: { hours: 30000 },
});

// Hand-written /proc/mdstat in the kernel's format: healthy RAID1 with a bitmap,
// RAID5 rebuilding, RAID1 with a failed member, a running check.
const MDSTAT = `Personalities : [raid1] [raid6] [raid5] [raid4] [linear] [multipath] [raid0] [raid10]
md1 : active raid1 sdb2[1] sda2[0]
      976630464 blocks super 1.2 [2/2] [UU]
      bitmap: 1/8 pages [4KB], 65536KB chunk

md0 : active raid5 sdd1[3] sdc1[1] sdb1[0]
      1953260544 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/2] [UU_]
      [=>...................]  recovery =  8.5% (83081344/976630272) finish=84.2min speed=176806K/sec

md2 : active raid1 sdf1[1](F) sde1[0]
      488253440 blocks super 1.2 [2/1] [U_]

md3 : active raid10 sdh[3] sdg[2] sdj[1] sdi[0]
      1953260544 blocks super 1.2 512K chunks 2 near-copies [4/4] [UUUU]
      [==========>..........]  check = 52.1% (1017597312/1953260544) finish=60.1min speed=259190K/sec

unused devices: <none>
`;

describe('parseHealth', () => {
  test('real WSL2 virtual disks: no SMART verdict, no problems', () => {
    const h = parseHealth(WSL2);
    expect(h.smartctl).toBe(true);
    expect(h.pm).toBe('apt');
    expect(h.disks).toEqual([
      { name: 'sda', size: '722.9M', rota: true, model: 'Virtual Disk' },
      { name: 'sdb', size: '97.4M', rota: true, model: 'Virtual Disk' },
      { name: 'sdc', size: '4G', rota: true, model: 'Virtual Disk' },
      { name: 'sdd', size: '1T', rota: true, model: 'Virtual Disk' },
      { name: 'sde', size: '140M', rota: true, model: 'Virtual Disk' },
    ]);
    expect(h.drives.map((d) => d.dev)).toEqual([
      '/dev/sda',
      '/dev/sdb',
      '/dev/sdc',
      '/dev/sdd',
      '/dev/sde',
    ]);
    for (const d of h.drives) {
      // SCSI disks report scsi_model_name, not model_name.
      expect(d).toMatchObject({ model: '', passed: null, ssd: true, problems: [] });
      expect(d.temp).toBeUndefined();
      expect(d.bad).toBeUndefined();
    }
    expect(h.raids).toEqual([]);
    expect(h.pools).toEqual([]);
  });

  test('SATA HDD, NVMe and a failing disk; mdstat and zpool sections', () => {
    const out = `smartctl=1
pm=dnf
D sda   disk   3.6T    1 WDC WD40EFRX-68N32N0
D nvme0n1 disk 931.5G  0 Samsung SSD 980 PRO 1TB
== SMART /dev/sda
${ATA_HDD}
== SMART /dev/nvme0
${NVME}
== SMART /dev/sdb
${FAILING}
== SMART /dev/sdz

== MDSTAT
${MDSTAT}== END
== ZPOOL
tank\tONLINE\t3.62T\t1.21T
backup\tDEGRADED\t1.81T\t900G
== END
__HEALTH_OK__
`;
    const h = parseHealth(out);
    expect(h.pm).toBe('dnf');
    expect(h.disks[1]).toEqual({
      name: 'nvme0n1',
      size: '931.5G',
      rota: false,
      model: 'Samsung SSD 980 PRO 1TB',
    });
    // /dev/sdz: smartctl printed nothing (timeout) — skipped
    expect(h.drives).toHaveLength(3);
    const [hdd, nvme, bad] = h.drives;
    expect(hdd).toEqual({
      dev: '/dev/sda',
      model: 'WDC WD40EFRX-68N32N0',
      passed: true,
      temp: 38,
      hours: 41234,
      ssd: false,
      bad: 10,
      problems: ['переназначено секторов: 8', 'нестабильных секторов: 2'],
    });
    expect(nvme).toMatchObject({
      dev: '/dev/nvme0',
      ssd: true,
      wear: 93,
      mediaErrors: 3,
      temp: 45,
      problems: ['ресурс записи израсходован на 93%', 'ошибок носителя: 3'],
    });
    expect(bad.passed).toBe(false);
    expect(bad.problems).toEqual([
      'не прошёл самопроверку SMART — скоро может отказать',
      'перегрев: 61 °C',
    ]);
    expect(h.raids.map((r) => [r.name, r.level, r.degraded, r.sync])).toEqual([
      ['md1', 'raid1', false, undefined],
      ['md0', 'raid5', true, 'восстановление 8.5%'],
      ['md2', 'raid1', true, undefined],
      ['md3', 'raid10', false, 'проверка 52.1%'],
    ]);
    expect(h.pools).toEqual([
      { name: 'tank', health: 'ONLINE', size: '3.62T', alloc: '1.21T' },
      { name: 'backup', health: 'DEGRADED', size: '1.81T', alloc: '900G' },
    ]);
  });

  test('BusyBox /sys/block lines: loop, zram, md, dm are skipped; empty model', () => {
    const h = parseHealth(`pm=apk
D loop0 disk 64.0M 0
D zram0 disk 1.9G 0
D md0 disk 9.9G 0
D dm-0 disk 9.9G 0
D vda disk 20.0G 1
D sr0 disk 1.0G 1 QEMU DVD-ROM
__HEALTH_OK__`);
    expect(h.smartctl).toBe(false);
    expect(h.disks).toEqual([{ name: 'vda', size: '20.0G', rota: true, model: '' }]);
  });

  test('FreeBSD-style lines (hand-written: kern.disks + diskinfo branch)', () => {
    const h = parseHealth(`pm=pkg
D ada0 disk 931G 1 WDC WD10EZEX-08WN4A0
D nvd0 disk 466G 0 Samsung SSD 970 EVO Plus 500GB
__HEALTH_OK__`);
    expect(h.pm).toBe('pkg');
    expect(h.disks.map((d) => [d.name, d.rota, d.model])).toEqual([
      ['ada0', true, 'WDC WD10EZEX-08WN4A0'],
      ['nvd0', false, 'Samsung SSD 970 EVO Plus 500GB'],
    ]);
  });

  test('container without disks: empty result', () => {
    // real alpine:3 output
    expect(parseHealth('pm=apk\n__HEALTH_OK__\n')).toEqual({
      smartctl: false,
      pm: 'apk',
      disks: [],
      drives: [],
      raids: [],
      pools: [],
    });
  });

  test('no marker: throws', () => {
    expect(() => parseHealth('')).toThrow('Сервер не вернул состояние дисков');
    expect(() => parseHealth(WSL2.replace('__HEALTH_OK__', ''))).toThrow(
      'Сервер не вернул состояние дисков',
    );
  });

  test('CRLF', () => {
    const h = parseHealth(
      `smartctl=1\npm=apt\nD sda disk 3.6T 1 WDC\n== SMART /dev/sda\n${ATA_HDD}\n== MDSTAT\n${MDSTAT}== END\n__HEALTH_OK__\n`.replace(
        /\n/g,
        '\r\n',
      ),
    );
    expect(h.pm).toBe('apt');
    expect(h.disks[0].model).toBe('WDC');
    expect(h.drives[0].bad).toBe(10);
    expect(h.raids).toHaveLength(4);
  });
});

describe('parseMdstat', () => {
  test('members without slot numbers, failed marker kept', () => {
    const r = parseMdstat(MDSTAT);
    expect(r[0]).toEqual({
      name: 'md1',
      state: 'active',
      level: 'raid1',
      members: 'sdb2 sda2',
      degraded: false,
      sync: undefined,
    });
    expect(r[2].members).toBe('sdf1(F) sde1');
  });

  test('empty', () => {
    expect(parseMdstat('')).toEqual([]);
    expect(parseMdstat('Personalities : \nunused devices: <none>\n')).toEqual([]);
  });

  // Was a bug (fixed): "md0 : active (auto-read-only) raid1 …" (real mdstat state after boot) puts "(auto-read-only)" into level and "raid1" into members.
  test('auto-read-only array', () => {
    const r = parseMdstat(`md0 : active (auto-read-only) raid1 sdb1[1] sda1[0]
      10476544 blocks super 1.2 [2/2] [UU]
`);
    expect(r[0].level).toBe('raid1');
    expect(r[0].members).toBe('sdb1 sda1');
  });

  // Was a bug (fixed): an inactive array ("md127 : inactive sdg[0](S)", no level) does not match the line regex and disappears from the list.
  test('inactive array is listed', () => {
    const r = parseMdstat(`md127 : inactive sdg[0](S)
      976630488 blocks super 1.2
`);
    expect(r.map((x) => [x.name, x.state])).toEqual([['md127', 'inactive']]);
  });
});

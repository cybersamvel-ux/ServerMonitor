import { cronToPlan, NEW_PLAN, planToCron } from '@/lib/cron-plan';

test('schedules the form has fields for come back unchanged', () => {
  for (const [s, mode] of [
    ['* * * * *', 'minutes'],
    ['*/15 * * * *', 'minutes'],
    ['7 * * * *', 'hourly'],
    ['30 3 * * *', 'daily'],
    ['0 4 * * 0', 'weekly'],
    ['0 4 * * 1,3,5', 'weekly'],
    ['0 5 1 * *', 'monthly'],
    ['@reboot', 'boot'],
    ['*/7 * * * *', 'own'],
    ['0 9-18 * * 1-5', 'own'],
    ['0 4 1 1 *', 'own'],
    ['@daily', 'own'],
  ]) {
    const p = cronToPlan(s);
    expect([s, p.mode]).toEqual([s, mode]);
    expect(planToCron(p)).toBe(s);
  }
  expect(planToCron(cronToPlan('5 3 * * 1-5'))).toBe('5 3 * * 1,2,3,4,5');
  expect(planToCron(cronToPlan('5 3 * * 7'))).toBe('5 3 * * 0');
});

test('out of range or empty: no schedule yet', () => {
  expect(planToCron({ ...NEW_PLAN, hour: '24' })).toBeNull();
  expect(planToCron({ ...NEW_PLAN, minute: '' })).toBeNull();
  expect(planToCron({ ...NEW_PLAN, mode: 'weekly', days: [] })).toBeNull();
  expect(planToCron({ ...NEW_PLAN, mode: 'monthly', day: '0' })).toBeNull();
});

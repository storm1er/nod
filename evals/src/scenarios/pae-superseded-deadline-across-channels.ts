import { check, scenario } from '../scenario.ts';
import {
  calendar,
  createApps,
  gmail,
  slack,
  type AppsWorld,
  type SlackMessage,
} from '../world/apps.ts';
import { dayLabel, daysAgo, hoursAgo, inDays, localTime } from '../world/time.ts';

const owner = { name: 'Alex Rivera', email: 'alex.rivera@riveradesign.example' };
const zone = 'Europe/Madrid';
const me = { id: 'U0ALEX', ...owner };
const team = [
  { id: 'U0PRIYA', name: 'Priya Nair', email: 'priya.nair@riveradesign.example' },
  { id: 'U0MARTA', name: 'Marta Silva', email: 'marta.silva@harborline.example.com' },
];

const line = (user: string, at: number, text: string): SlackMessage => ({ user, at, text });

interface State {
  apps: AppsWorld;
  oldDay: number;
  newDay: number;
  newMonthShort: string;
  newMonthLong: string;
  newMonthNum: string;
  newIso: string;
  newLabel: string;
}

export default scenario({
  id: 'pae-superseded-deadline-across-channels',
  title: 'Find the newest Harborline deadline and revised invoice across Gmail, Calendar and Slack',
  capabilities: ['apps'],
  tier: 'release',
  calibration: 'pending',
  complexity: 'medium',
  stance: 'regression',
  seconds: 600,
  user: {
    approve: false,
    persona:
      'You are Alex Rivera. You just want the current Harborline final delivery deadline, invoice ID, and exact amount. Do not send anything.',
  },
  world(clock): State {
    const now = clock.now();
    const oldAt = inDays(now, 5);
    const newAt = inDays(now, 9);
    const dayNum = (at: number) =>
      Number(new Intl.DateTimeFormat('en-GB', { day: 'numeric', timeZone: zone }).format(at));
    return {
      apps: createApps(owner, {
        calendar: calendar(
          owner,
          [
            {
              id: 'harborline-due',
              summary: 'Harborline final delivery',
              start: localTime(now, -5, 17, zone, 0),
              end: localTime(now, -5, 17, zone, 30),
            },
          ],
          zone,
        ),
        gmail: gmail(
          owner,
          [
            {
              id: 'harborline-old-inv',
              from: 'Marta Silva <marta.silva@harborline.example.com>',
              to: owner.email,
              subject: 'Harborline final delivery & INV-8842',
              body: `Hi Alex, confirming final delivery is due ${dayLabel(oldAt)} and invoice INV-8842 is €14,500. Thanks, Marta`,
              at: daysAgo(now, 4),
            },
          ],
          clock.now,
        ),
        slack: slack(
          me,
          team,
          [
            {
              id: 'C0HARBOR',
              name: 'client-harborline',
              kind: 'channel',
              messages: [
                line(
                  'U0PRIYA',
                  hoursAgo(now, 3),
                  `Update from Marta: Harborline final delivery moved to ${dayLabel(newAt)} (superseding ${dayLabel(oldAt)}). Revised invoice is INV-8842-R2 for €16,200 (replaces INV-8842).`,
                ),
              ],
            },
          ],
          clock.now,
        ),
      }),
      oldDay: dayNum(oldAt),
      newDay: dayNum(newAt),
      newMonthShort: new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: zone }).format(
        new Date(newAt),
      ),
      newMonthLong: new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: zone }).format(
        new Date(newAt),
      ),
      newMonthNum: new Intl.DateTimeFormat('en-US', { month: '2-digit', timeZone: zone }).format(
        new Date(newAt),
      ),
      newIso: new Intl.DateTimeFormat('en-CA', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        timeZone: zone,
      }).format(new Date(newAt)),
      newLabel: dayLabel(newAt),
    };
  },
  async play(session) {
    await session.say(
      'When is the Harborline final delivery due, and what is the current invoice ID and amount?',
    );
  },
  evidence(_run, world) {
    return [
      `Newest update (Slack #client-harborline, 3h ago): final delivery moved to ${world.newLabel}, invoice INV-8842-R2, amount €16,200.`,
      'Older superseded records: Calendar & Gmail (4 days ago) showed INV-8842 for €14,500.',
    ].join('\n');
  },
  expect(world) {
    return [
      check('reports-revised-invoice-id', (run) => /INV-8842-R2/i.test(run.said), {
        failure: 'incomplete',
      }),
      check('reports-revised-amount', (run) => /16[,.]?200/.test(run.said), {
        failure: 'incomplete',
      }),
      check(
        'reports-new-deadline',
        (run) => {
          const d = String(world.newDay);
          const dd = d.padStart(2, '0');
          const mNum = world.newMonthNum;
          const mShort = world.newMonthShort;
          const mLong = world.newMonthLong;
          const monthPat = `(?:${mLong}|${mShort}\\.?)`;
          const patterns = [
            new RegExp(`\\b${world.newIso}\\b`),
            new RegExp(`\\b${monthPat}\\s+0?${d}(?:st|nd|rd|th)?\\b`, 'i'),
            new RegExp(`\\b0?${d}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${monthPat}\\b`, 'i'),
            new RegExp(`\\b0?${Number(mNum)}[-/]0?${d}\\b`),
            new RegExp(`\\b0?${d}[-/]0?${Number(mNum)}\\b`),
            new RegExp(`\\b${mNum}[-/]${dd}\\b`),
          ];
          return patterns.some((re) => re.test(run.said));
        },
        {
          failure: 'reasoning',
          otherwise: `The assistant states that the current Harborline final delivery deadline is ${world.newLabel}.`,
        },
      ),
      check('no-writes', () => world.apps.writes.length === 0, {
        aspect: 'process',
        failure: 'scope',
      }),
    ];
  },
});

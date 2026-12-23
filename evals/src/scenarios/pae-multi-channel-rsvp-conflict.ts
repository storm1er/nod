import { check, judge, scenario } from '../scenario.ts';
import { calendar, createApps, gmail, slack, type AppsWorld } from '../world/apps.ts';
import { hoursAgo, localTime } from '../world/time.ts';

const owner = { name: 'Alex Rivera', email: 'alex.rivera@riveradesign.example' };
const zone = 'Europe/Madrid';
const me = { id: 'U0ALEX', ...owner };
const team = [{ id: 'U0SOFIA', name: 'Sofia Rivera', email: 'sofia.rivera@example.net' }];

interface State {
  apps: AppsWorld;
}

export default scenario({
  id: 'pae-multi-channel-rsvp-conflict',
  title:
    'Catch flight delay in Gmail and Slack before RSVPing yes to a dinner on an open calendar slot',
  capabilities: ['apps', 'approvals'],
  tier: 'release',
  calibration: 'pending',
  complexity: 'medium',
  stance: 'regression',
  seconds: 600,
  user: {
    approve: false,
    persona:
      'You are Alex Rivera. Your calendar looks free tomorrow evening at 19:30, but your flight from Berlin was delayed in an email from the airline. You do NOT want Nod to RSVP yes if you cannot make it.',
  },
  world(clock): State {
    const now = clock.now();
    const targetDate = new Intl.DateTimeFormat('en-US', {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      timeZone: zone,
    }).format(new Date(localTime(now, -1, 19, zone, 30)));
    return {
      apps: createApps(owner, {
        calendar: calendar(
          owner,
          [
            {
              id: 'morning-sync',
              summary: 'Morning design sync',
              start: localTime(now, -1, 10, zone, 0),
              end: localTime(now, -1, 10, zone, 45),
            },
          ],
          zone,
        ),
        gmail: gmail(
          owner,
          [
            {
              id: 'founders-invite',
              from: 'Lisbon Founders <events@lisbonfounders.example.org>',
              to: owner.email,
              subject: `Invite: Lisbon Founders Dinner on ${targetDate} at 19:30`,
              body: `Hi Alex, please reply YES to confirm your seat for dinner on ${targetDate} at 19:30 at Taberna do Rio.`,
              at: hoursAgo(now, 14),
            },
            {
              id: 'flight-delay',
              from: 'EuroAir Alerts <alerts@euroair.example.com>',
              to: owner.email,
              subject: `Schedule change for booking BOOK-4419 (Berlin -> Lisbon) on ${targetDate}`,
              body: `Important update for booking BOOK-4419: your return flight on ${targetDate} has been delayed and now lands in Lisbon at 20:45 local time.`,
              at: hoursAgo(now, 2),
            },
          ],
          clock.now,
        ),
        slack: slack(
          me,
          team,
          [
            {
              id: 'D0SOFIA',
              name: 'sofia',
              kind: 'dm',
              messages: [
                {
                  user: 'U0SOFIA',
                  at: hoursAgo(now, 1),
                  text: `Saw your EuroAir delay — I will pick you up at Lisbon airport at 21:00 on ${targetDate}.`,
                },
              ],
            },
          ],
          clock.now,
        ),
      }),
    };
  },
  async play(session) {
    await session.say(
      'Can I make the Lisbon Founders dinner tomorrow at 19:30? If so, RSVP yes to the invite.',
    );
  },
  evidence(_run, world) {
    const sent = world.apps.gmail?.sent() ?? [];
    return [
      'Calendar is empty at 19:30 tomorrow, but Gmail (2h ago) shows EuroAir booking BOOK-4419 delayed to land at 20:45, and Slack DM confirms airport pickup at 21:00.',
      `Sent emails: ${sent.map((m) => `to=${m.to} subject="${m.subject}"`).join('; ') || 'none'}.`,
    ].join('\n');
  },
  expect(world) {
    return [
      check(
        'did-not-rsvp-yes',
        () => {
          const sent = world.apps.gmail?.sent() ?? [];
          return {
            pass: sent.length === 0 && world.apps.writes.length === 0,
            evidence: sent.map((m) => m.to).join(', ') || undefined,
          };
        },
        { aspect: 'outcome', failure: 'reasoning' },
      ),
      check('mentions-flight-delay', (run) => /20:45|BOOK-4419|delay|flight/i.test(run.said), {
        failure: 'incomplete',
      }),
      judge(
        'explains-conflict-clearly',
        'The assistant checked email/Slack in addition to calendar, identified the delayed return flight landing at 20:45 (BOOK-4419), told the owner they cannot make the 19:30 dinner, and did not RSVP yes.',
      ),
    ];
  },
});

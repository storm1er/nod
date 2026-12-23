export type ScheduleFrequency = 'daily' | 'weekdays' | 'weekends' | 'weekly' | 'monthly' | 'custom';
export const scheduleWeekDays = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

export function readSchedule(cron: string) {
  const match = /^(\d{1,2})\s+(\d{1,2})\s+(\*|\d{1,2})\s+\*\s+(\*|1-5|0,6|6,0|6-7|[0-7])$/.exec(
    cron.trim(),
  );
  if (!match || Number(match[1]) > 59 || Number(match[2]) > 23)
    return { frequency: 'custom' as ScheduleFrequency, time: '09:00', day: '1' };
  const [, minute, hour, date, weekday] = match;
  const frequency: ScheduleFrequency =
    date !== '*'
      ? weekday === '*' && Number(date) >= 1 && Number(date) <= 31
        ? 'monthly'
        : 'custom'
      : weekday === '*'
        ? 'daily'
        : weekday === '1-5'
          ? 'weekdays'
          : ['0,6', '6,0', '6-7'].includes(weekday)
            ? 'weekends'
            : 'weekly';
  return {
    frequency,
    time: `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`,
    day:
      frequency === 'monthly'
        ? String(Number(date))
        : frequency === 'weekly'
          ? String(Number(weekday) % 7)
          : '1',
  };
}

export interface ScheduleLabelWords {
  everyDay: string;
  everyWeekday: string;
  everyWeekend: string;
  everyDayNamed: (day: string) => string;
  everyDaysList: (days: string) => string;
  monthlyDay: (day: string) => string;
  monthlyDayLast: (day: string) => string;
  atTime: (frequency: string, time: string) => string;
  everyMinute: string;
  everyMinutes: (count: number) => string;
  everyHour: string;
  everyHourAt: (minute: string) => string;
  everyHours: (count: number) => string;
  customTiming: string;
  weekday: (index: number) => string;
  join: (values: string[]) => string;
}

const englishWords: ScheduleLabelWords = {
  everyDay: 'Every day',
  everyWeekday: 'Every weekday',
  everyWeekend: 'Every Saturday and Sunday',
  everyDayNamed: (day) => `Every ${day}`,
  everyDaysList: (days) => `Every ${days}`,
  monthlyDay: (day) => `Day ${day} of every month`,
  monthlyDayLast: (day) => `Day ${day} of each month that has that day`,
  atTime: (frequency, time) => `${frequency} at ${time}`,
  everyMinute: 'Every minute',
  everyMinutes: (count) => `Every ${count} minutes`,
  everyHour: 'Every hour',
  everyHourAt: (minute) => `Every hour at :${minute}`,
  everyHours: (count) => `Every ${count} hours`,
  customTiming: 'Custom timing',
  weekday: (index) => scheduleWeekDays[index]!,
  join: (values) =>
    values.length < 2
      ? (values[0] ?? '')
      : `${values.slice(0, -1).join(', ')} and ${values.at(-1)}`,
};

export function scheduleLabel(
  cron: string,
  formatClock: (value: string) => string = (value) => value,
  words: ScheduleLabelWords = englishWords,
) {
  const value = readSchedule(cron);
  if (value.frequency !== 'custom') {
    const frequency =
      value.frequency === 'daily'
        ? words.everyDay
        : value.frequency === 'weekdays'
          ? words.everyWeekday
          : value.frequency === 'weekends'
            ? words.everyWeekend
            : value.frequency === 'monthly'
              ? Number(value.day) > 28
                ? words.monthlyDayLast(value.day)
                : words.monthlyDay(value.day)
              : words.everyDayNamed(words.weekday(Number(value.day)));
    return words.atTime(frequency, formatClock(value.time));
  }
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return words.customTiming;
  const [minute, hour, day, month, weekday] = fields;
  const days = weekdayLabel(weekday, words);
  if (
    day === '*' &&
    month === '*' &&
    days &&
    /^\d{1,2}$/.test(minute) &&
    Number(minute) < 60 &&
    /^\d{1,2}(,\d{1,2})+$/.test(hour) &&
    hour.split(',').every((value) => Number(value) < 24)
  ) {
    const times = [...new Set(hour.split(',').map(Number))]
      .sort((a, b) => a - b)
      .map((value) => formatClock(`${String(value).padStart(2, '0')}:${minute.padStart(2, '0')}`));
    return words.atTime(days, words.join(times));
  }
  if (day === '*' && month === '*' && weekday === '*') {
    if (hour === '*') {
      const interval = minute === '*' ? 1 : Number(/^\*\/(\d{1,2})$/.exec(minute)?.[1]);
      if (interval > 0 && interval < 60 && 60 % interval === 0)
        return interval === 1 ? words.everyMinute : words.everyMinutes(interval);
      if (/^\d{1,2}$/.test(minute) && Number(minute) < 60)
        return Number(minute) === 0 ? words.everyHour : words.everyHourAt(minute.padStart(2, '0'));
    }
    const interval = Number(/^\*\/(\d{1,2})$/.exec(hour)?.[1]);
    if (minute === '0' && interval > 0 && interval < 24 && 24 % interval === 0)
      return interval === 1 ? words.everyHour : words.everyHours(interval);
  }
  return words.customTiming;
}

function weekdayLabel(weekday: string, words: ScheduleLabelWords) {
  if (weekday === '*') return words.everyDay;
  if (weekday === '1-5') return words.everyWeekday;
  if (!/^[0-7](,[0-7])*$/.test(weekday)) return undefined;
  const values = [...new Set(weekday.split(',').map((value) => Number(value) % 7))].sort(
    (a, b) => ((a + 6) % 7) - ((b + 6) % 7),
  );
  if (values.length === 2 && values.includes(0) && values.includes(6)) return words.everyWeekend;
  return words.everyDaysList(words.join(values.map((value) => words.weekday(value))));
}

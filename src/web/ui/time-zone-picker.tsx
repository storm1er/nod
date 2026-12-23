import { SearchPicker } from './search-picker';
import { useTranslation } from 'react-i18next';

const timeZoneLabelKeys = {
  choose: 'dateTime.zoneChoose',
  search: 'dateTime.zoneSearch',
  placeholder: 'dateTime.zonePlaceholder',
  clear: 'dateTime.zoneClear',
  list: 'dateTime.zoneList',
  empty: 'dateTime.zoneEmpty',
};

const zones = Intl.supportedValuesOf?.('timeZone') ?? [];

export function TimeZonePicker({
  savedZone,
  ...props
}: {
  value: string;
  savedZone?: string;
  disabled?: boolean;
  labelledBy: string;
  onChange(value: string): void;
}) {
  const { t } = useTranslation('settings');
  const choices = [...new Set([savedZone ?? props.value, props.value, 'UTC', ...zones])].sort();
  return (
    <SearchPicker
      {...props}
      options={choices.map((zone) => ({ value: zone, label: zone.replaceAll('_', ' ') }))}
      labels={{
        choose: t(timeZoneLabelKeys.choose),
        search: t(timeZoneLabelKeys.search),
        placeholder: t(timeZoneLabelKeys.placeholder),
        clear: t(timeZoneLabelKeys.clear),
        list: t(timeZoneLabelKeys.list),
        empty: t(timeZoneLabelKeys.empty),
      }}
    />
  );
}

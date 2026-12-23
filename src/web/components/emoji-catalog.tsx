import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import Picker, { Categories, EmojiStyle, Theme } from 'emoji-picker-react';
import { Flag, Gamepad2, Heart, Leaf, Lightbulb, Plane, Smile, Utensils } from '../ui/icons';
import { currentTheme, subscribeTheme } from '../lib/theme';

const EmojiPicker = (Picker as typeof Picker & { default?: typeof Picker }).default ?? Picker;
const categoryIcons = {
  [Categories.SMILEYS_PEOPLE]: <Smile size={18} aria-hidden="true" />,
  [Categories.ANIMALS_NATURE]: <Leaf size={18} aria-hidden="true" />,
  [Categories.FOOD_DRINK]: <Utensils size={18} aria-hidden="true" />,
  [Categories.TRAVEL_PLACES]: <Plane size={18} aria-hidden="true" />,
  [Categories.ACTIVITIES]: <Gamepad2 size={18} aria-hidden="true" />,
  [Categories.OBJECTS]: <Lightbulb size={18} aria-hidden="true" />,
  [Categories.SYMBOLS]: <Heart size={18} aria-hidden="true" />,
  [Categories.FLAGS]: <Flag size={18} aria-hidden="true" />,
};
export default function EmojiCatalog({
  onSelect,
  autoFocus = true,
  skinTones = true,
}: {
  onSelect(emoji: string, name: string): void;
  autoFocus?: boolean;
  skinTones?: boolean;
}) {
  const theme = useSyncExternalStore(subscribeTheme, currentTheme, () => 'light');
  const { t } = useTranslation('common');
  return (
    <EmojiPicker
      emojiStyle={EmojiStyle.NATIVE}
      theme={theme === 'dark' ? Theme.DARK : Theme.LIGHT}
      width="100%"
      height="100%"
      categoryIcons={categoryIcons}
      autoFocusSearch={autoFocus}
      skinTonesDisabled={!skinTones}
      searchPlaceholder={t('emoji.search')}
      previewConfig={{ showPreview: false }}
      categories={[
        { category: Categories.SMILEYS_PEOPLE, name: t('emoji.categories.smileysPeople') },
        { category: Categories.ANIMALS_NATURE, name: t('emoji.categories.animalsNature') },
        { category: Categories.FOOD_DRINK, name: t('emoji.categories.foodDrink') },
        { category: Categories.TRAVEL_PLACES, name: t('emoji.categories.travelPlaces') },
        { category: Categories.ACTIVITIES, name: t('emoji.categories.activities') },
        { category: Categories.OBJECTS, name: t('emoji.categories.objects') },
        { category: Categories.SYMBOLS, name: t('emoji.categories.symbols') },
        { category: Categories.FLAGS, name: t('emoji.categories.flags') },
      ]}
      onEmojiClick={(selection) => {
        if (!selection.isCustom)
          onSelect(selection.emoji, selection.names.at(-1) ?? selection.emoji);
      }}
    />
  );
}

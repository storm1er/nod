import { z } from 'zod';
import { isClayAvatar } from './clay-avatar.ts';
import { isMessageReaction } from './emoji.ts';
import type { ModelSelection } from './models';
import { uploadedAvatarPattern } from './bot-profile.ts';

export {
  avatarUpload,
  botEmojis,
  botGreetingLimit,
  botInstructionsLimit,
  botJobLimit,
  botName,
  botNameLimit,
  botNames,
  botOpenSources,
  type BotOpenSource,
  pickBotName,
} from './bot-profile.ts';

export const botAvatarSchema = z.union([
  z.literal(''),
  z.string().refine(isClayAvatar, 'Choose a valid avatar.'),
  z.string().refine(isMessageReaction, 'Choose one emoji.'),
  z.string().regex(uploadedAvatarPattern),
]);

export type BotAvatar = z.infer<typeof botAvatarSchema>;
export type BotStatus = 'idle' | 'working' | 'needs_you' | 'failed';

export interface Bot {
  id: string;
  name: string;
  job: string;
  instructions: string;
  avatar: BotAvatar;
  model: ModelSelection;
  createdAt: string;
  status: BotStatus;
  groupId: string | null;
  question: string | null;
  lastMessage: { from: 'owner' | 'bot'; text: string; at: string } | null;
  latestReply: { id: string; at: string } | null;
}

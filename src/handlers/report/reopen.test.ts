import { expect, it, vi } from 'vitest';
import { Collection, GuildMember, ForumChannel } from 'discord.js';


vi.mock('../../store.js', () => ({ createStore: () => ({ get: async () => undefined, set: async () => {}, delete: async () => true }) }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }),
}));
vi.mock('../../config.js', () => ({ loadConfig: () => ({ guildId: 'g', forumChannelId: 'forum', staffRole: 'staff' }) }));
vi.mock('../../wiki/links.js', () => ({ logHelpUrl: () => '', galaxyUpdateUrl: () => '' }));
vi.mock('../../wiki/wiki.js', () => ({ getIndex: () => null }));
vi.mock('../../wiki/searcher.js', () => ({ searchWiki: vi.fn(), formatWikiResults: vi.fn() }));
vi.mock('../../integrations/vikunja/sync.js', () => ({
  queueVikunjaSync: vi.fn(), queueVikunjaRelation: vi.fn(), queueVikunjaEmbedComment: vi.fn(),
}));

import { BotReportActions } from './report-actions.js';
import { StoredReport } from './report-store.js';
import * as titles from './title-sync.js';
import { queueVikunjaSync } from '../../integrations/vikunja/sync.js';

function setup(tags = ['CLOSED', 'BUG', 'Priority 3', 'Nate']) {
  const forum = Object.create(ForumChannel.prototype, {
    id: { value: 'forum' },
    availableTags: { value: [...new Set([...tags, 'OPEN', 'WAITING FOR DEV'])].map(name => ({ id: name, name })) },
  });
  const member = Object.create(GuildMember.prototype, { roles: { value: { cache: new Set(['staff']) } } });
  const thread = {
    id: '12345678', parentId: 'forum', isThread: () => true, appliedTags: tags,
    messages: { fetch: async () => new Collection() },
    client: { user: { id: 'bot' } }, fetch: vi.fn(), edit: vi.fn(),
  };
  thread.fetch.mockResolvedValue(thread);
  thread.edit.mockImplementation(async patch => ({ ...thread, ...patch }));
  const interaction = {
    member, guild: { channels: { cache: new Map([['forum', forum]]) } }, channel: thread,
    customId: 'staff_actions_123', values: ['waitdev'], reply: vi.fn(), deferReply: vi.fn(), editReply: vi.fn(),
  };
  const bot = new BotReportActions();
  const select = () => bot.staffSelect(interaction as never);
  return { thread, interaction, select, bot, forum };
}

it('offers staff a reopen option and restores a moved report with its original priority and assignee', async () => {
  const { thread, interaction, bot, select } = setup();
  const title = vi.spyOn(titles, 'setThreadStatusEmoji').mockResolvedValue(undefined);
  const sync = vi.spyOn(StoredReport, 'syncFromThread').mockResolvedValue(null);
  const update = vi.spyOn(StoredReport, 'update').mockResolvedValue(null);
  await bot.staffActions(interaction as never);
  expect(interaction.reply.mock.calls[0][0].components[0].toJSON().components[0].options)
    .toContainEqual(expect.objectContaining({ value: 'waitdev' }));
  await select();
  const patch = { archived: false, locked: false, appliedTags: ['BUG', 'Priority 3', 'Nate', 'OPEN', 'WAITING FOR DEV'] };
  expect(thread.edit).toHaveBeenCalledWith(patch);
  expect(title).toHaveBeenCalledWith(expect.objectContaining(patch), 'waiting-for-dev');
  expect(sync).toHaveBeenCalledWith(expect.objectContaining(patch));
  expect(update).toHaveBeenCalledWith(thread.id, { lastActivityAt: expect.any(Number) });
  expect(queueVikunjaSync).toHaveBeenCalledWith(expect.objectContaining(patch));
  vi.restoreAllMocks();
});

it('replaces conflicting statuses without duplicating OPEN or claiming success on a failed edit', async () => {
  const { thread, select, interaction } = setup(['OPEN', 'WAITING FOR USER', 'IN PROGRESS', 'FIXED', 'BUG']);
  thread.edit.mockRejectedValue(new Error('Discord denied the edit'));
  await select();
  expect(thread.edit).toHaveBeenCalledWith(expect.objectContaining({ appliedTags: ['OPEN', 'BUG', 'WAITING FOR DEV'] }));
  expect(interaction.editReply).toHaveBeenCalledWith({ content: expect.stringContaining('Could not confirm') });
});

it('rejects unauthorized clicks and other forums', async () => {
  const { interaction, thread, select } = setup();
  interaction.member.roles.cache.clear();
  await select();
  expect(interaction.reply).toHaveBeenCalled();
  interaction.member.roles.cache.add('staff');
  thread.parentId = 'other';
  await select();
  expect(thread.edit).not.toHaveBeenCalled();
});

it('refuses to discard unrelated tags or reopen without both status tags', async () => {
  const { forum, thread, select } = setup(['CLOSED', 'BUG', 'Priority 3', 'Nate', 'custom']);
  await select();
  thread.appliedTags = ['CLOSED'];
  forum.availableTags.pop();
  await select();
  expect(thread.edit).not.toHaveBeenCalled();
});

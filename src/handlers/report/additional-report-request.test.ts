import { expect, it, vi } from 'vitest';
import { GuildMember } from 'discord.js';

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

function setup(roles = ['staff']) {
  const member = Object.create(GuildMember.prototype, { roles: { value: { cache: new Set(roles) } } });
  const thread = {
    id: '12345678', parentId: 'forum', isThread: () => true, appliedTags: [], archived: false, locked: false,
    fetchStarterMessage: async () => ({ embeds: [{ fields: [{ name: 'By', value: '<@42>' }] }] }),
    send: vi.fn(),
  };
  const interaction = {
    member, guild: {}, channel: thread, customId: 'staff_select_123', values: ['askreport'],
    reply: vi.fn(), deferReply: vi.fn(), editReply: vi.fn(),
  };
  const bot = new BotReportActions();
  return { thread, interaction, bot };
}

it('offers staff the request and pings only the reporter above the Additional Report button', async () => {
  const { thread, interaction, bot } = setup();
  await bot.staffActions({ ...interaction, customId: 'staff_actions_123' } as never);
  expect(interaction.reply.mock.calls[0][0].components[0].toJSON().components[0].options)
    .toContainEqual(expect.objectContaining({ value: 'askreport', label: 'Request Additional Report' }));
  await bot.staffSelect(interaction as never);
  const sent = thread.send.mock.calls[0][0];
  expect(sent.content).toBe('<@42>');
  expect(sent.allowedMentions).toEqual({ users: ['42'] });
  expect(sent.embeds[0].toJSON().description).toContain('tap **Additional Report** below');
  const buttons = sent.components[0].toJSON().components;
  expect(buttons.map((b: { custom_id: string }) => b.custom_id)).toEqual(['additional_report_123', 'staff_actions_123']);
  expect(interaction.editReply).toHaveBeenCalledWith({ content: 'Asked <@42> for an additional report.' });
});

it('rejects non-staff and closed reports without posting', async () => {
  const outsider = setup([]);
  await outsider.bot.staffSelect(outsider.interaction as never);
  expect(outsider.interaction.reply).toHaveBeenCalled();
  const closed = setup();
  closed.thread.archived = true;
  await closed.bot.staffSelect(closed.interaction as never);
  expect(closed.interaction.editReply).toHaveBeenCalledWith({ content: expect.stringContaining('Reopen this report first') });
  expect(outsider.thread.send).not.toHaveBeenCalled();
  expect(closed.thread.send).not.toHaveBeenCalled();
});

import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { type CommandInteraction, type StringSelectMenuInteraction, GuildMember, PermissionFlagsBits } from 'discord.js';
import { MetadataStorage } from 'discordx';

vi.mock('../../store.js', () => ({ createStore: () => {
  const data = new Map();
  return { get: async (k: string) => data.get(k), set: async (k: string, v: unknown) => data.set(k, v), delete: async (k: string) => data.delete(k) };
} }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }),
}));
vi.mock('../../config.js', () => ({ loadConfig: () => ({ guildId: 'g', forumChannelId: 'forum', staffRole: 'staff', mainRepo: 'org/repo', uatWaitBranch: 'testing', projectName: 'StarPilot' }) }));
vi.mock('../../wiki/links.js', () => ({ logHelpUrl: () => '', galaxyUpdateUrl: () => '' }));
vi.mock('../../wiki/wiki.js', () => ({ getIndex: () => null }));
vi.mock('../../wiki/searcher.js', () => ({ searchWiki: vi.fn(), formatWikiResults: vi.fn() }));
vi.mock('../../integrations/vikunja/sync.js', () => ({
  queueVikunjaSync: vi.fn(), queueVikunjaRelation: vi.fn(), queueVikunjaEmbedComment: vi.fn(),
}));

import * as github from '../../github.js';
import { BotReportActions, TestingShortcuts } from './report-actions.js';
import './default-assignee-command.js';
import * as watches from './uat-wait.js';
import * as titles from './title-sync.js';
import * as tags from './forum-tags.js';
import * as service from './report-service.js';
import * as tracker from './route-tracker.js';
import * as closing from './close-scheduler.js';
import { StoredReport } from './report-store.js';

it('registers default-assignee as a group inside report-actions', async () => {
  await MetadataStorage.instance.build();
  const commands = MetadataStorage.instance.applicationCommandSlashes;
  const root = commands.filter(c => c.name === 'report-actions');
  expect(root).toHaveLength(1);
  expect(commands.some(c => c.name === 'default-assignee')).toBe(false);
  const json = await root[0].toJSON() as { defaultMemberPermissions?: unknown; options?: { name: string; options?: { name: string }[] }[] };
  expect(json.options?.map(o => o.name)).toEqual(expect.arrayContaining(['update-thread', 'staff-actions', 'assignee-emoji', 'default-assignee']));
  expect(json.options?.find(o => o.name === 'default-assignee')?.options?.map(o => o.name).sort()).toEqual(['clear', 'set', 'show']);
  expect(json.defaultMemberPermissions).toBe(PermissionFlagsBits.ManageThreads);

  const routed = MetadataStorage.instance.applicationCommandSlashesFlat
    .filter(c => c.group === 'report-actions' && c.subgroup === 'default-assignee');
  expect(Object.fromEntries(routed.map(c => [c.name, c.key]))).toEqual({ set: 'set', clear: 'clear', show: 'show' });
  expect(root[0].guilds).toEqual(['g']);
});

it('is loaded by the entrypoint', () => {
  const entrypoint = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  expect(entrypoint).toMatch(/^import '\.\/handlers\/report\/default-assignee-command\.js';$/m);
});

function staffInteraction(staff = true) {
  const member = Object.create(GuildMember.prototype);
  Object.defineProperty(member, 'roles', { value: { cache: new Set(staff ? ['staff'] : ['scholar']) } });
  return {
    id: 'choice', member, guild: {}, reply: vi.fn(), editReply: vi.fn(), deferred: false,
    async deferReply() { this.deferred = true; },
    channel: {
      id: 'thread', parentId: 'forum', isThread: () => true,
      client: {}, messages: { fetch: async () => [] },
      fetchStarterMessage: async () => ({
        components: [{ type: 1, components: [{ type: 2, customId: 'staff_actions_42' }] }],
        embeds: [{ fields: [{ name: 'By', value: '<@123>' }] }],
      }),
      send: vi.fn().mockResolvedValue({ id: 'prompt' }),
    },
  };
}

it('registers all staff shortcuts with the staff menu permissions', async () => {
  await MetadataStorage.instance.build();
  for (const name of ['next', 'logs', 'ready', 'update']) {
    const command = MetadataStorage.instance.applicationCommandSlashes.find(c => c.name === name)!;
    expect(command.guilds).toEqual(['g']);
    expect(await command.toJSON()).toMatchObject({ defaultMemberPermissions: PermissionFlagsBits.ManageThreads });
  }
});

it('rejects non-staff and locked threads before posting', async () => {
  const cmd = new TestingShortcuts();
  const denied = staffInteraction(false);
  await cmd.next(denied as unknown as CommandInteraction);
  expect(denied.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('Only staff') }));
  const locked = staffInteraction();
  vi.spyOn(closing, 'getScheduledClose').mockResolvedValueOnce({} as never);
  await cmd.next(locked as unknown as CommandInteraction);
  expect(locked.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('closing soon') }));
  expect(locked.channel.send).not.toHaveBeenCalled();
});

function mockForum() {
  vi.spyOn(tracker, 'getForum').mockResolvedValue({ id: 'forum' } as never);
  vi.spyOn(tags, 'ensureForumTag').mockResolvedValue({} as never);
  vi.spyOn(service, 'swapForumTags').mockResolvedValue(undefined);
  vi.spyOn(titles, 'setThreadStatusEmoji').mockResolvedValue(undefined);
  vi.spyOn(StoredReport, 'syncFromThread').mockResolvedValue(undefined);
}

it('marks Fix Incoming and watches the next commit without a modal', async () => {
  mockForum();
  const watch = vi.spyOn(watches, 'watchCommit').mockResolvedValue(undefined);
  const interaction = staffInteraction();
  await new TestingShortcuts().next(interaction as unknown as CommandInteraction);
  expect(interaction.channel.send).toHaveBeenCalledTimes(1);
  expect(watch).toHaveBeenCalledWith('thread', expect.objectContaining({
    ticketId: '42', submitterId: '123', audience: 'any', staffMessage: '', msgId: 'prompt',
  }));
  expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('fix incoming') }));
});

it.each([
  ['logs', 'route', 'Send Route'],
  ['ready', 'anytime', 'Ready'],
] as const)('/%s posts the matching response button immediately', async (command, mode, label) => {
  mockForum();
  const interaction = staffInteraction();
  await new TestingShortcuts()[command](interaction as unknown as CommandInteraction);
  const post = interaction.channel.send.mock.calls[0][0];
  expect(post.components[0].toJSON().components[0]).toMatchObject({ label, custom_id: `ready_${mode}_any_42_123` });
});

it('/update waits for staff to choose the minimum commit before requesting a route', async () => {
  mockForum();
  const choices = ['a', 'b'].map(c => ({
    sha: c.repeat(40), short: c.repeat(7), subject: 'Test fix', branch: 'testing', date: '2026-12-01T00:00:00Z',
  }));
  vi.spyOn(github, 'fetchCommitChoices').mockResolvedValueOnce(choices);
  const interaction = staffInteraction();
  await new TestingShortcuts().update(interaction as unknown as CommandInteraction);
  expect(interaction.channel.send).not.toHaveBeenCalled();
  const picker = interaction.editReply.mock.calls[0][0].components[0].toJSON().components[0];
  expect(picker.options.map((o: { value: string }) => o.value)).toEqual(choices.map(c => c.sha));
  await new BotReportActions().handleWaitCommitSelect({
    ...interaction, customId: picker.custom_id, values: [choices[1].sha], deferUpdate: vi.fn(),
  } as unknown as StringSelectMenuInteraction);
  const post = interaction.channel.send.mock.calls[0][0];
  expect(post.embeds[0].toJSON().description).toContain(choices[1].short);
  expect(post.components[0].toJSON().components[0].custom_id).toBe('ready_newer_any_42_123');
});

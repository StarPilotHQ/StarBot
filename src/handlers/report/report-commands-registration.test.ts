import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { type CommandInteraction, GuildMember, PermissionFlagsBits } from 'discord.js';
import { MetadataStorage } from 'discordx';

vi.mock('../../store.js', () => ({ createStore: () => ({ get: async () => undefined, set: async () => {}, delete: async () => true }) }));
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

import { NextCommand } from './report-actions.js';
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

function nextInteraction(staff = true) {
  const member = Object.create(GuildMember.prototype);
  Object.defineProperty(member, 'roles', { value: { cache: new Set(staff ? ['staff'] : ['scholar']) } });
  return {
    member, guild: {}, reply: vi.fn(), editReply: vi.fn(), deferred: false,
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

it('registers /next as a standalone guild command with the staff menu permissions', async () => {
  await MetadataStorage.instance.build();
  const next = MetadataStorage.instance.applicationCommandSlashes.find(c => c.name === 'next')!;
  expect(next.guilds).toEqual(['g']);
  expect(await next.toJSON()).toMatchObject({ defaultMemberPermissions: PermissionFlagsBits.ManageThreads });
});

it('rejects non-staff and locked threads before posting', async () => {
  const cmd = new NextCommand();
  const denied = nextInteraction(false);
  await cmd.next(denied as unknown as CommandInteraction);
  expect(denied.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('Only staff') }));
  const locked = nextInteraction();
  vi.spyOn(closing, 'getScheduledClose').mockResolvedValueOnce({} as never);
  await cmd.next(locked as unknown as CommandInteraction);
  expect(locked.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('closing soon') }));
  expect(locked.channel.send).not.toHaveBeenCalled();
});

it('marks Fix Incoming and watches the next commit without a modal', async () => {
  vi.spyOn(tracker, 'getForum').mockResolvedValue({ id: 'forum' } as never);
  vi.spyOn(tags, 'ensureForumTag').mockResolvedValue({} as never);
  vi.spyOn(service, 'swapForumTags').mockResolvedValue(undefined);
  vi.spyOn(titles, 'setThreadStatusEmoji').mockResolvedValue(undefined);
  vi.spyOn(StoredReport, 'syncFromThread').mockResolvedValue(undefined);
  const watch = vi.spyOn(watches, 'watchCommit').mockResolvedValue(undefined);
  const interaction = nextInteraction();
  await new NextCommand().next(interaction as unknown as CommandInteraction);
  expect(interaction.channel.send).toHaveBeenCalledTimes(1);
  expect(watch).toHaveBeenCalledWith('thread', expect.objectContaining({
    ticketId: '42', submitterId: '123', audience: 'any', staffMessage: '', msgId: 'prompt',
  }));
  expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('fix incoming') }));
});

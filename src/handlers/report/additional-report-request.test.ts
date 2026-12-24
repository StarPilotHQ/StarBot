import { expect, it, vi } from 'vitest';
import { Collection, ComponentType, ForumChannel, GuildMember } from 'discord.js';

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
vi.mock('../../comma.js', () => ({
  normalizeRouteInput: (s: string) => s,
  parseRouteComponents: () => ({ provider: 'comma' }),
  parseNormalizedRoute: () => ({ dongleId: 'd', routeName: 'r' }),
  validateRoute: async () => ({ valid: true, public: true, rlogsAvailable: true }),
  computeRouteLogIssues: () => [],
  extractRouteIds: () => [],
  replaceRouteIds: (s: string) => s,
  fetchRouteCommitInfo: vi.fn(),
}));
vi.mock('./route-tracker.js', async importOriginal => ({
  ...await importOriginal<typeof import('./route-tracker.js')>(),
  addAdditionalRoutesToTracker: vi.fn(),
}));

import { BotReportActions } from './report-actions.js';
import { StoredReport } from './report-store.js';
import * as titles from './title-sync.js';

const tagNames = ['OPEN', 'WAITING FOR DEV', 'WAITING FOR USER', 'IN PROGRESS', 'BUG'];

function setup(roles = ['staff'], applied = ['OPEN', 'WAITING FOR DEV', 'BUG']) {
  const forum = Object.create(ForumChannel.prototype, {
    id: { value: 'forum' },
    availableTags: { value: tagNames.map(name => ({ id: name, name })) },
  });
  const member = Object.create(GuildMember.prototype, { roles: { value: { cache: new Set(roles) } } });
  const history = new Collection<string, unknown>();
  const thread = {
    id: '12345678', name: 'Bug Report', parentId: 'forum', isThread: () => true, appliedTags: applied,
    archived: false, locked: false, url: 'https://discord.com/channels/g/12345678',
    client: { user: { id: 'bot' } },
    fetchStarterMessage: async () => ({
      embeds: [{ fields: [{ name: 'By', value: '<@42>' }, { name: '​', value: '[Mods Route Tracker →](https://discord.com/channels/g/777)' }] }],
    }),
    messages: { fetch: vi.fn(async (id?: unknown) => (typeof id === 'string' ? history.get(id) : history)) },
    setAppliedTags: vi.fn(async (tags: string[]) => { thread.appliedTags = tags; }),
    sentEdit: vi.fn(),
    send: vi.fn(async () => ({ id: '9000001', url: 'https://discord.com/channels/g/12345678/9000001', edit: thread.sentEdit })),
  };
  const interaction = {
    member, guild: { channels: { cache: new Map([['forum', forum]]) } }, channel: thread,
    customId: 'staff_select_123', values: ['askreport'], user: { id: '42' },
    reply: vi.fn(), deferReply: vi.fn(), editReply: vi.fn(),
  };
  vi.spyOn(titles, 'setThreadStatusEmoji').mockResolvedValue(undefined);
  vi.spyOn(StoredReport, 'syncFromThread').mockResolvedValue(null);
  vi.spyOn(StoredReport, 'update').mockResolvedValue(null);
  vi.spyOn(StoredReport, 'get').mockResolvedValue(null);
  return { thread, interaction, history, bot: new BotReportActions() };
}

it('marks the report WAITING FOR USER and asks the reporter for an Additional Report', async () => {
  const { thread, interaction, bot } = setup();
  await bot.staffActions({ ...interaction, customId: 'staff_actions_123' } as never);
  expect(interaction.reply.mock.calls[0][0].components[0].toJSON().components[0].options)
    .toContainEqual(expect.objectContaining({ value: 'askreport', label: 'Request Additional Report' }));
  await bot.staffSelect(interaction as never);
  expect(thread.appliedTags).toEqual(['OPEN', 'BUG', 'WAITING FOR USER']);
  expect(titles.setThreadStatusEmoji).toHaveBeenCalledWith(thread, 'waiting-for-user');
  const sent = thread.send.mock.calls[0][0];
  expect(sent.content).toBe('<@42>');
  expect(sent.allowedMentions).toEqual({ users: ['42'] });
  expect(sent.embeds[0].toJSON().description).toContain('tap **Additional Report** below');
  const [ready] = sent.components[0].toJSON().components;
  expect(ready).toMatchObject({ label: 'Additional Report', custom_id: 'ready_details_any_123_42' });
  expect(interaction.editReply).toHaveBeenCalledWith({ content: expect.stringContaining('WAITING FOR USER') });
  vi.restoreAllMocks();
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
  expect(closed.thread.setAppliedTags).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

it('an Additional Report on a waiting report moves it back to WAITING FOR DEV', async () => {
  const { thread, interaction, history, bot } = setup(['staff'], ['OPEN', 'WAITING FOR USER', 'BUG']);
  const prompt = {
    id: '555', author: { id: 'bot' }, components: [{}], embeds: [{ title: '🧪 Waiting for User', data: {} }], edit: vi.fn(async () => {}),
  };
  history.set('555', prompt);
  const modal = {
    ...interaction, customId: 'additional_report_modal_1',
    fields: { getTextInputValue: (id: string) => (id === 'route_id' ? 'd/r' : 'it braked hard') },
  };
  await bot.additionalReportModal(modal as never);
  expect(thread.appliedTags).toEqual(['OPEN', 'BUG', 'WAITING FOR DEV']);
  expect(titles.setThreadStatusEmoji).toHaveBeenCalledWith(thread, 'waiting-for-dev');
  expect(prompt.edit).toHaveBeenCalledWith(expect.objectContaining({ components: [] }));
  expect(modal.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('WAITING FOR DEV') }));
  vi.restoreAllMocks();
});

function waitingPrompt(audience: string, open = true) {
  return {
    id: '555', author: { id: 'bot' }, embeds: [{ title: '🧪 Waiting for User', data: {} }], edit: vi.fn(async () => {}),
    components: open ? [{ type: ComponentType.ActionRow, components: [{ customId: `ready_route_${audience}_123_42` }] }] : [],
  };
}

function additionalReport(interaction: object, user: string, customId = 'additional_report_modal_1') {
  return {
    ...interaction, customId, user: { id: user },
    member: Object.create(GuildMember.prototype, { roles: { value: { cache: new Set() } } }),
    editReply: vi.fn(),
    fields: { getTextInputValue: (id: string) => (id === 'route_id' ? 'd/r' : 'details') },
  };
}

it('only the submitter or staff can answer a submitter-only prompt with a plain Additional Report', async () => {
  const { thread, interaction, history, bot } = setup(['staff'], ['OPEN', 'WAITING FOR USER', 'BUG']);
  const prompt = waitingPrompt('sub');
  history.set('555', prompt);
  await bot.additionalReportModal(additionalReport(interaction, '99') as never);
  expect(thread.send).toHaveBeenCalled();
  expect(thread.appliedTags).toEqual(['OPEN', 'WAITING FOR USER', 'BUG']);
  expect(prompt.edit).not.toHaveBeenCalled();
  await bot.additionalReportModal(additionalReport(interaction, '42') as never);
  expect(thread.appliedTags).toEqual(['OPEN', 'BUG', 'WAITING FOR DEV']);
  vi.restoreAllMocks();
});

it('a second submission against an answered prompt does not repeat the status change', async () => {
  const { thread, interaction, history, bot } = setup(['staff'], ['OPEN', 'WAITING FOR USER', 'BUG']);
  const prompt = waitingPrompt('any', false);
  history.set('555', prompt);
  const modal = additionalReport(interaction, '42', 'additional_report_modal_ready_123_555');
  await bot.additionalReportModal(modal as never);
  expect(thread.send).toHaveBeenCalledTimes(1);
  expect(thread.appliedTags).toEqual(['OPEN', 'WAITING FOR USER', 'BUG']);
  expect(prompt.edit).not.toHaveBeenCalled();
  expect(modal.editReply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.not.stringContaining('WAITING FOR DEV') }));
  vi.restoreAllMocks();
});

it('adds a working Staff Actions button to additional report and feedback cards', async () => {
  const { thread, interaction, bot } = setup();
  await bot.additionalReportModal(additionalReport(interaction, '42') as never);
  const buttons = thread.sentEdit.mock.calls[0][0].components[0].toJSON().components;
  expect(buttons.map((b: { custom_id: string }) => b.custom_id)).toEqual(['split_9000001', 'staff_actions_2345678']);

  thread.send.mockClear();
  await bot.handleReadyFeedbackSubmit(additionalReport(interaction, '42', 'readyfb_modal_2345678_555') as never);
  const [feedback] = thread.send.mock.calls[0] as unknown as [{ components: { toJSON(): { components: { custom_id: string }[] } }[] }];
  const [button] = feedback.components[0].toJSON().components;
  expect(button.custom_id).toBe('staff_actions_2345678');

  await bot.staffActions({ ...interaction, customId: button.custom_id } as never);
  expect(interaction.reply.mock.calls[0][0].components[0].toJSON().components[0].custom_id).toBe('staff_select_2345678');
  const outsider = setup([]);
  await outsider.bot.staffActions({ ...outsider.interaction, customId: button.custom_id } as never);
  expect(outsider.interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('permission') }));
  vi.restoreAllMocks();
});

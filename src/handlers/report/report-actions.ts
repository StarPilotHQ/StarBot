import { Discord, ButtonComponent, ModalComponent, SelectMenuComponent, Slash, SlashGroup, Guild, ContextMenu, SlashOption } from 'discordx';
import type { CommandInteraction, StringSelectMenuInteraction, ActionRow, MessageActionRowComponent, MessageContextMenuCommandInteraction } from 'discord.js';
import {
  type ButtonInteraction,
  type ModalSubmitInteraction,
  type ThreadChannel,
  type ForumChannel,
  type Message,
  type User,
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ComponentType,
  GuildMember,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  LabelBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
  UserSelectMenuBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import { loadConfig } from '../../config.js';
import { galaxyUpdateUrl, logHelpUrl } from '../../wiki/links.js';
import { createLogger } from '../../logger.js';
import { createStore } from '../../store.js';
import { COLORS, formatGitCommit, discordTimestamp, timeAgo, isStaleBuild } from '../../util.js';
import { normalizeRouteInput, parseNormalizedRoute, parseRouteComponents, validateRoute, computeRouteLogIssues, extractRouteIds, replaceRouteIds, fetchRouteCommitInfo, type RouteComponents } from '../../comma.js';
import { randomUUID } from 'node:crypto';
import { fetchCommitChoices, type CommitChoice } from '../../github.js';
import { getForum, addAdditionalRoutesToTracker, createRouteTrackerThread, routeNumberLabel, TRACKER_FIELD_PREFIX } from './route-tracker.js';
import { resolveTagIds, buildActionRow, buildDonateRow, swapForumTags } from './report-service.js';
import {
  setThreadStatusEmoji,
  setThreadStatusAndClose,
  setReportCloseHandler,
  stripLeadingEmoji,
  withThreadLock,
  isRateLimit,
  retryDelay,
  splitReportTitle,
  composeReportTitle,
  computeStatusTitle,
  maxRenameLength,
  MAX_TITLE_LEN,
  fitTitle,
  withCurrentBadge,
  scheduleBadgeSync,
  scheduleBadgeBackfill,
} from './title-sync.js';
import { scheduleClose, getScheduledClose, nextCloseAt, closingNoticeField, cancelCloseRow, cancelScheduledClose, stripClosingNoticeFrom } from './close-scheduler.js';
import { watchCommit, cancelCommitWatch, hasCommitWatch, setCommitWaitFinalizer } from './uat-wait.js';
import { waitBranchConfigured, getLastSeenSha } from './commit-watcher.js';
import { StoredReport } from './report-store.js';
import { PRIORITY_EMOJIS, PRIORITY_LEVELS, PRIORITY_TAG_NAMES, priorityFromTags, priorityFromTitle, setPriorityInTitle, type PriorityLevel } from './priority.js';
import { splitBadge } from './report-title.js';
import { ASSIGNEE_FIELD, assigneeField, assigneeIdFromFields, claimAssigneeEmoji, clearAssigneeEmoji, parseAssigneeEmoji, reportsNeedingBadgeSync } from './assignee-badge.js';
import { ensureForumTag } from './forum-tags.js';
import { addAssigneeTags, fitPostTags, resolveAssigneeTagId, type Assignee } from './assignee-tags.js';
import { getFreeze } from './freeze-state.js';
import { fixedButtonLabel, fixedModalTitle, labelForThread, reportNoun } from './report-copy.js';
import {
  scheduleSnooze,
  getScheduledSnooze,
  cancelSnooze,
  reopenSnoozedThread,
  finalizeSnoozeMessage,
  wakesField,
  snoozeDurationMs,
  DEFAULT_SNOOZE,
} from './snooze-scheduler.js';
import { queueVikunjaEmbedComment, queueVikunjaRelation, queueVikunjaSync } from '../../integrations/vikunja/sync.js';

const log = createLogger('report-actions');

function repoOwner(repo: string): string {
  return repo.split('/')[0];
}

// The comma installer reads `owner/branch` (it assumes the repo is `owner/openpilot`), so users get the branch, never the repo name.
function branchSwitchHint(owner: string, branch: string): string {
  return `If you're on a different branch, you can switch in Galaxy under **System Tools → Advanced Options**. For a fresh install, use \`${owner}/${branch}\`.`;
}

export function hasStaffRole(member: GuildMember): boolean {
  return member.roles.cache.has(loadConfig().staffRole);
}

function hasScholarRole(member: GuildMember): boolean {
  const { scholarRole } = loadConfig();
  return scholarRole != null && member.roles.cache.has(scholarRole);
}

export function canRenameThread(member: GuildMember): boolean {
  return hasStaffRole(member) || hasScholarRole(member);
}

export function setReportAssignee(
  thread: ThreadChannel,
  guild: import('discord.js').Guild,
  assignee: Assignee | null,
): Promise<boolean> {
  return withThreadLock(`assignee:${thread.id}`, () => applyReportAssignee(thread, guild, assignee));
}

async function applyReportAssignee(
  thread: ThreadChannel,
  guild: import('discord.js').Guild,
  assignee: Assignee | null,
): Promise<boolean> {
  const starter = await thread.fetchStarterMessage({ force: true });
  const embed = starter?.embeds[0];
  if (starter && embed) {
    const updated = EmbedBuilder.from(embed);
    const idx = embed.fields?.findIndex(f => f.name === ASSIGNEE_FIELD) ?? -1;
    if (assignee) {
      const field = assigneeField(assignee.userId);
      if (idx >= 0) updated.spliceFields(idx, 1, field);
      else updated.addFields(field);
    } else if (idx >= 0) {
      updated.spliceFields(idx, 1);
    }
    await StoredReport.update(thread.id, { assigneeId: undefined });
    await scheduleBadgeSync(thread);
    try {
      await starter.edit({ embeds: [updated] });
    } catch (err) {
      log.warn({ err, threadId: thread.id }, 'Failed to update assignee on starter embed');
      return false;
    }
  }
  await StoredReport.update(thread.id, { assigneeId: assignee?.userId ?? null });
  await scheduleBadgeSync(thread);

  if (assignee) {
    await thread.members.add(assignee.userId).catch(err => log.warn({ err }, 'Failed to add member to thread'));
  }

  const forum = await getForum(guild, loadConfig().forumChannelId);
  if (forum) {
    const assigneeTagId = assignee ? await resolveAssigneeTagId(forum, assignee) : null;
    const assigneeTagIds = new Set(forum.availableTags.filter(t => t.name.startsWith('Assignee ')).map(t => t.id));
    const assignedTagIds = new Set(resolveTagIds(forum, ['ASSIGNED']));
    const existing = (thread.appliedTags as string[]).filter(
      id => !assigneeTagIds.has(id) && !assignedTagIds.has(id),
    );
    await thread.setAppliedTags(assignee ? addAssigneeTags(forum, existing, assigneeTagId) : existing).catch(() => {});
  }
  return true;
}

const RENAME_OPTION = { label: 'Rename Thread', value: 'rename', emoji: '✏️', description: "Change this report thread's title" };

function staffActionsButton(ticketId: string): ButtonBuilder {
  return new ButtonBuilder().setCustomId(`staff_actions_${ticketId}`).setLabel('Staff Actions').setStyle(ButtonStyle.Primary).setEmoji('🛠️');
}

function threadTicketId(thread: ThreadChannel): string {
  return String(parseInt(thread.id.slice(-7), 10));
}

function buildStaffActionsReply(ticketId: string, renameOnly = false) {
  const select = new StringSelectMenuBuilder()
    .setCustomId(`staff_select_${ticketId}`)
    .setPlaceholder('Choose an action...')
    .addOptions(
      ...(renameOnly ? [RENAME_OPTION] : [
        { label: 'Assign', value: 'assign', emoji: '👤', description: 'Assign a staff member to this report' },
        { label: 'Request User Testing', value: 'waituser', emoji: '🧪', description: 'Ask the user to test and report back' },
        { label: 'Request Additional Report', value: 'askreport', emoji: '📝', description: 'Ask the user to describe what happened with Additional Report' },
        { label: 'Reopen / Waiting for Dev', value: 'waitdev', emoji: '🔓', description: 'Restore this driving report to Open and Waiting for Dev' },
        { label: 'Merge', value: 'merge', emoji: '🔀', description: 'Merge this report into another thread' },
        { label: 'Set Priority', value: 'priority', emoji: '🚦', description: 'Reclassify or remove the priority (0 = highest, 5 = lowest)' },
        RENAME_OPTION,
        { label: 'Snooze', value: 'snooze', emoji: '😴', description: 'Temporarily close and auto-reopen later' },
        { label: 'Close', value: 'close', emoji: '🔐', description: 'Close this report' },
      ]),
    );
  const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
  return { content: 'Select a staff action:', components: [row], flags: MessageFlags.Ephemeral } as const;
}

async function closeThread(thread: ThreadChannel, guild: import('discord.js').Guild): Promise<void> {
  const config = loadConfig();
  const forum = await getForum(guild, config.forumChannelId);
  if (!forum) return;
  // A wake timer must never reopen a thread that's being permanently closed.
  await cancelSnooze(thread.id);
  // Neither may a commit watch; all close paths funnel through here.
  await cancelCommitWatch(thread.id);
  await swapForumTags(thread, forum, { remove: ['OPEN', 'WAITING FOR DEV', 'WAITING FOR USER', IN_PROGRESS_TAG], add: ['CLOSED'] });
  // No .catch: a rate-limit must propagate so title-sync can retry. Lock before
  // archive - archiving first blocks the lock edit.
  if (!thread.locked) await thread.setLocked(true);
  if (!thread.archived) await thread.setArchived(true);
  await StoredReport.syncFromThread(thread);
  await StoredReport.markClosed(thread.id);
}

// title-sync's deferred worker and restart recovery finalize closes; give it a
// way to do so without an import cycle.
setReportCloseHandler(thread => closeThread(thread, thread.guild));

// The commit watcher activates waits by running the "newer than a specific
// commit" WaitUser flow with the landed commit; injected to avoid an import cycle.
setCommitWaitFinalizer(async (thread, forum, entry, commit) => {
  await finalizeWaitUser(thread, forum, {
    mode: 'newer',
    audience: entry.audience,
    message: entry.staffMessage,
    submitterId: entry.submitterId,
    ticketId: entry.ticketId,
    requiredSha: commit.sha,
    requiredShort: commit.short,
    branch: commit.branch,
    requiredDate: commit.date,
  });
});

async function updateThreadButtons(thread: ThreadChannel): Promise<string | null> {
  const starter = await thread.fetchStarterMessage();
  if (!starter) return null;

  const embed = starter.embeds[0];
  if (!embed) return null;

  const titleMatch = embed.title?.match(/\((\d+)\)\s*$/);
  const ticketId = titleMatch?.[1] ?? threadTicketId(thread);

  const actionRow = buildActionRow(ticketId);
  const edited = await starter.edit({ components: [actionRow] }).catch(err => { log.warn({ err }, 'Failed to update thread buttons'); return null; });
  if (!edited) return null;
  return ticketId;
}

// choices is snapshotted so the select handler doesn't refetch a list that may have rotated.
const waitCommitStore = createStore<{
  message: string; audience: string; submitterId: string; ticketId: string; threadId: string; choices: CommitChoice[];
}>('wait-commit-pending', { ttl: 15 * 60 * 1000 });

const readyReqStore = createStore<{ requiredShort?: string; requiredDate?: string }>(
  'wait-ready-req', { ttl: 30 * 24 * 60 * 60 * 1000 });

const pendingAdditionalReportStore = createStore<{
  userId: string;
  threadId: string;
  routeInput: string;
  details: string;
  readyMsgId: string | null;
}>('pending-additional-report', { ttl: 15 * 60 * 1000 });


const CLOSING_LOCK_MSG = "This report is closing soon - it can't be reopened until then.";

function snoozeLockMsg(pendingSnooze: { wakeAt: number }): string {
  return `This report is snoozed and will reopen <t:${Math.floor(pendingSnooze.wakeAt / 1000)}:R>. Use **Reopen Now** on the snooze notice to cancel it early.`;
}

function routeIdInput(required: boolean): TextInputBuilder {
  return new TextInputBuilder({
    custom_id: 'route_id',
    style: TextInputStyle.Short,
    placeholder: 'dongle_id/route_name, connect.comma.ai, or stable.konik.ai URL',
    required,
    max_length: 256,
  });
}

function buildAdditionalReportModal(customId: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(customId)
    .setTitle('Additional Report');

  modal.addLabelComponents(new LabelBuilder().setLabel('Route ID').setTextInputComponent(routeIdInput(true)));

  const detailsInput = new TextInputBuilder({
    custom_id: 'details',
    style: TextInputStyle.Paragraph,
    placeholder: 'What additional info should we know?',
    required: false,
    max_length: 1024,
  });
  modal.addLabelComponents(new LabelBuilder().setLabel('Details (optional)').setTextInputComponent(detailsInput));

  return modal;
}

// Split threads have no `By` field, so fall back to the linked Original Report's starter.
// Pre-"Reported By" threads put the reporting user as a leading mention in the content.
const leadingMention = (content?: string | null): string => content?.trimStart().match(/^<@!?(\d+)>/)?.[1] ?? '';

export async function resolveSubmitterId(thread: ThreadChannel, guild: import('discord.js').Guild): Promise<string> {
  const starter = await thread.fetchStarterMessage().catch(() => null);
  const fields = starter?.embeds[0]?.fields;
  const direct = fields?.find(f => f.name === 'By')?.value.match(/<@(\d+)>/)?.[1];
  if (direct) return direct;
  const directLegacy = leadingMention(starter?.content);
  if (directLegacy) return directLegacy;

  // Original Report URL: .../channels/<guild>/<channel>/<msg>
  const origUrl = fields?.find(f => /Original Report/.test(f.value ?? ''))?.value?.match(/\]\((.+?)\)/)?.[1];
  const origChannelId = origUrl?.split('/').slice(-2, -1)[0];
  if (origChannelId) {
    const origChannel = await guild.channels.fetch(origChannelId).catch(() => null);
    if (origChannel?.isThread()) {
      const origStarter = await origChannel.fetchStarterMessage().catch(() => null);
      const resolved = origStarter?.embeds[0]?.fields?.find(f => f.name === 'By')?.value.match(/<@(\d+)>/)?.[1];
      if (resolved) return resolved;
      const resolvedLegacy = leadingMention(origStarter?.content);
      if (resolvedLegacy) return resolvedLegacy;
    }
  }
  return '';
}

async function notifyAssigneeReady(thread: ThreadChannel, respondingUserId: string, link?: string): Promise<void> {
  const starter = await thread.fetchStarterMessage().catch(() => null);
  const assigneeId = starter?.embeds[0]?.fields?.find(f => f.name === '👤 Assigned to')?.value.match(/<@(\d+)>/)?.[1];
  if (!assigneeId || assigneeId === respondingUserId) return;
  await thread.send({
    content: `🔔 <@${assigneeId}> - <@${respondingUserId}> marked this **ready for another look**.${link ? ` [View their response](${link})` : ''}`,
    allowedMentions: { users: [assigneeId] },
  }).catch(err => log.warn({ err }, 'Failed to ping assignee on ready'));
}

interface WaitUserParams {
  mode: string;
  audience: string;
  message: string;
  submitterId: string;
  ticketId: string;
  requiredSha?: string;
  requiredShort?: string;
  branch?: string;
  requiredDate?: string;
}

const WAITING_FOR_USER_TITLE = '🧪 Waiting for User';
export const FIX_INCOMING_TITLE = '🔧 Fix In Progress';
const IN_PROGRESS_TAG = 'IN PROGRESS';

function isStaleWaitEmbed(m: Message, botId?: string): boolean {
  if (botId && m.author.id !== botId) return false;
  const title = m.embeds[0]?.title;
  // components present = WaitUser prompt still actionable (completed ones strip
  // components); fix-incoming embeds never have components
  return (m.components.length > 0 && title === WAITING_FOR_USER_TITLE) || title === FIX_INCOMING_TITLE;
}

function isOpenReadyPrompt(m: Message, botId?: string): boolean {
  return (!botId || m.author.id === botId) &&
    m.components.length > 0 &&
    m.embeds[0]?.title === WAITING_FOR_USER_TITLE;
}

export async function findOpenReadyPrompt(thread: ThreadChannel): Promise<Message | null> {
  const botId = thread.client.user?.id;
  const messages = await thread.messages.fetch({ limit: 50 }).catch(() => null);
  if (!messages) return null;
  return messages.find(m => isOpenReadyPrompt(m, botId)) ?? null;
}

async function readyPromptAccepts(thread: ThreadChannel, msgId: string, userId: string, member: unknown): Promise<boolean> {
  const msg = await thread.messages.fetch(msgId).catch(() => null);
  if (!msg || !isOpenReadyPrompt(msg, thread.client.user?.id)) return false;
  const readyId = msg.components
    .filter(row => row.type === ComponentType.ActionRow)
    .flatMap(row => (row as ActionRow<MessageActionRowComponent>).components)
    .map(c => c.customId ?? '')
    .find(id => id.startsWith('ready_')) ?? '';
  const [, , audience, , submitterId] = readyId.split('_');
  if (audience !== 'sub' || userId === submitterId) return true;
  return member instanceof GuildMember && hasStaffRole(member);
}

async function clearOpenWaitUserPrompts(thread: ThreadChannel): Promise<void> {
  // Superseding staff actions cancel the watch even if Discord history is unavailable.
  await cancelCommitWatch(thread.id);
  const botId = thread.client.user?.id;
  const messages = await thread.messages.fetch({ limit: 50 }).catch(err => {
    log.warn({ err, threadId: thread.id }, 'Failed to fetch messages to clear prior Waiting for User prompts');
    return null;
  });
  if (!messages) return;

  const stale = messages.filter(m => isStaleWaitEmbed(m, botId));

  for (const msg of stale.values()) {
    await readyReqStore.delete(msg.id);
    await msg.delete().catch(err =>
      log.warn({ err, msgId: msg.id }, 'Failed to delete prior Waiting for User prompt (may already be gone)'));
  }
}

export type WaitUserResult = { applied: 'fix-incoming' } | { applied: 'waiting-for-user'; requiredDate?: string };

export async function finalizeWaitUser(thread: ThreadChannel, forum: ForumChannel, params: WaitUserParams): Promise<WaitUserResult> {
  if (params.mode === 'newernow' && waitBranchConfigured()) {
    await finalizeFixIncoming(thread, forum, params);
    return { applied: 'fix-incoming' };
  }

  // Legacy newernow (no watch branch): the gate date is "now".
  const requiredDate = params.requiredDate ?? (params.mode === 'newernow' ? new Date().toISOString() : undefined);

  await clearOpenWaitUserPrompts(thread);

  // Best-effort (no deferred retry like closeThread): swallow even rate-limits.
  await swapForumTags(thread, forum, { remove: ['WAITING FOR DEV', IN_PROGRESS_TAG], add: ['WAITING FOR USER'] })
    .catch(err => log.warn({ err }, 'Failed to swap forum tags for WAITING FOR USER'));
  await setThreadStatusEmoji(thread, 'waiting-for-user');

  const needsRoute = params.mode !== 'anytime';
  const details = params.mode === 'details';
  let action = params.mode === 'anytime'
    ? "Click **Ready** below when you've tested and have feedback to share (no @pings please)."
    : details
      ? 'Please tap **Additional Report** below and add the route from this drive. In the details, tell us what you did, what happened, and what you expected instead (no @pings please).'
      : "A **new route** is needed to reopen this report. Click **Send Route** below to submit one once you've tested (no @pings please).";

  let intro = '';
  let required = '';
  if (params.mode === 'newer' && params.requiredSha) {
    const { mainRepo, testingBranch } = loadConfig();
    if (params.branch === testingBranch) {
      intro = `An attempted fix for this issue has been pushed to the **${testingBranch}** branch. Please update, test it, and let us know if the issue is resolved.\n\n`;
      action = `If the issue persists, we need a **new route** from the updated **${testingBranch}** build to investigate further. Click **Send Route** below to submit one once you've tested (no @pings please).`;
    }
    const committed = params.requiredDate ? discordTimestamp(params.requiredDate) : null;
    required = `\n\nThe route must be on commit ${formatGitCommit(params.requiredSha, `github.com/${mainRepo}`)} (${params.branch}${committed ? `, committed ${committed}` : ''}) or newer.`;
  } else if (params.mode === 'newernow' && requiredDate) {
    const committed = discordTimestamp(requiredDate);
    const { testingBranch, projectName, mainRepo } = loadConfig();
    required =`\n\nThe route must be on a commit newer than the latest one${committed ? ` as of ${committed}` : ''}. An update will be pushed to the \`${testingBranch}\` branch of ${projectName} shortly.\n\n${branchSwitchHint(repoOwner(mainRepo), testingBranch)}`;
  }

  const embed = new EmbedBuilder()
    .setColor(COLORS.amber)
    .setTitle(WAITING_FOR_USER_TITLE)
    .setDescription(`${intro}${params.message ? params.message + '\n\n' : ''}${action}${required}`)
    .setTimestamp();

  // With no resolvable submitter, a 'sub' Ready and the Fixed button reject everyone -
  // fall back to an ungated Ready and drop Fixed.
  if (!params.submitterId) {
    log.warn({ threadId: thread.id, ticketId: params.ticketId }, 'No submitter resolved; posting ungated Ready without Fixed button');
  }
  const readyAudience = params.submitterId ? params.audience : 'any';
  const label = await labelForThread(thread.id, thread.name);
  const buttons = [
    new ButtonBuilder()
      .setCustomId(`ready_${params.mode}_${readyAudience}_${params.ticketId}_${params.submitterId}`)
      .setLabel(details ? 'Additional Report' : needsRoute ? 'Send Route' : 'Ready')
      .setStyle(ButtonStyle.Success)
      .setEmoji(details ? '📝' : needsRoute ? '🛣️' : '✅'),
  ];
  if (params.submitterId) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`fixed_${params.audience}_${params.ticketId}_${params.submitterId}`)
        .setLabel(fixedButtonLabel(label))
        .setStyle(ButtonStyle.Success)
        .setEmoji('🎉'),
    );
  }
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);

  const sent = await thread.send({
    content: params.submitterId ? `<@${params.submitterId}>` : undefined,
    embeds: [embed],
    components: [row],
    allowedMentions: params.submitterId ? { users: [params.submitterId] } : undefined,
  });
  await StoredReport.syncFromThread(thread);
  if (requiredDate) {
    await readyReqStore.set(sent.id, {
      requiredShort: params.requiredSha ? (params.requiredShort ?? params.requiredSha.slice(0, 7)) : undefined,
      requiredDate,
    });
  }
  return { applied: 'waiting-for-user', requiredDate };
}

async function requestTesting(
  interaction: ModalSubmitInteraction | CommandInteraction,
  thread: ThreadChannel,
  forum: ForumChannel,
  { mode, audience, message, submitterId, ticketId }: WaitUserParams,
) {
  if (mode === 'newernow') {
    const content = await markFixIncoming(thread, forum, { audience, message, submitterId, ticketId });
    await interaction.editReply({ content, components: [] });
    return;
  }

  if (mode === 'newer') {
    const choices = await fetchCommitChoices();
    if (choices.length === 0) {
      await interaction.editReply({ content: "Couldn't reach GitHub or GitLab to list commits. Try again in a moment.", components: [] });
      return;
    }
    await waitCommitStore.set(interaction.id, { message, audience, submitterId, ticketId, threadId: thread.id, choices });
    const select = new StringSelectMenuBuilder()
      .setCustomId(`wcommit_${interaction.id}`)
      .setPlaceholder('Select the minimum required commit…')
      .addOptions(choices.map(c => {
        const label = `${c.branch} ${c.short} - ${c.subject}`;
        // plain text only - Discord doesn't render <t:…> markup in option descriptions
        const when = c.date ? c.date.replace('T', ' ').replace(/Z$/, ' UTC') : null;
        const ago = c.date ? timeAgo(c.date) : null;
        return {
          label: label.length > 100 ? label.slice(0, 99) + '…' : label,
          value: c.sha,
          description: when ? (ago ? `${when} - ${ago}` : when) : undefined,
        };
      }));
    await interaction.editReply({
      content: 'Pick the commit the new route must be on (or newer):',
      components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)],
    });
    return;
  }

  await finalizeWaitUser(thread, forum, { mode, audience, message, submitterId, ticketId });
  await interaction.editReply({ content: 'Report marked **WAITING FOR USER**.', components: [] });
}

// "From commit newer than now" with the commit watcher configured: the report
// stays dev-side (⚪ fix-incoming, IN PROGRESS tag) until the commit watcher
// finishes the notification delay.
async function markFixIncoming(thread: ThreadChannel, forum: ForumChannel, params: Omit<WaitUserParams, 'mode'>): Promise<string> {
  const result = await finalizeWaitUser(thread, forum, { ...params, mode: 'newernow' });
  return result.applied === 'fix-incoming'
    ? `Report marked **fix incoming** (⚪) - watching \`${loadConfig().uatWaitRepo ?? loadConfig().mainRepo}#${loadConfig().uatWaitBranch}\` for the next commit; the user will be prompted then.`
    : `Report marked **WAITING FOR USER** - required a build newer than the latest commit${result.requiredDate ? ` as of ${discordTimestamp(result.requiredDate)}` : ''}.`;
}

async function finalizeFixIncoming(thread: ThreadChannel, forum: ForumChannel, params: WaitUserParams): Promise<void> {
  await clearOpenWaitUserPrompts(thread);

  const tagged = await ensureForumTag(forum, IN_PROGRESS_TAG);
  await swapForumTags(thread, tagged, { remove: ['WAITING FOR USER', 'WAITING FOR DEV'], add: [IN_PROGRESS_TAG] })
    .catch(err => log.warn({ err }, 'Failed to swap forum tags for fix-incoming'));
  await setThreadStatusEmoji(thread, 'fix-incoming');

  const { uatWaitRepo, uatWaitBranch, mainRepo } = loadConfig();
  if (!uatWaitBranch) return; // unreachable: guarded by waitBranchConfigured() in finalizeWaitUser
  const installOwner = repoOwner(uatWaitRepo ?? mainRepo);
  const label = await labelForThread(thread.id, thread.name);

  const description =
    `${params.message ? params.message + '\n\n' : ''}` +
    `The developers are working on your ${reportNoun(label)}. The fix will land in the next batch of commits pushed to the \`${uatWaitBranch}\` branch of ${loadConfig().projectName}.` +
    `\n\n${branchSwitchHint(installOwner, uatWaitBranch)}` +
    `\n\nThis thread will update automatically at least 15 minutes after StarBot sees a new commit. Then update your local install. See [Using Galaxy (recommended)](${galaxyUpdateUrl()}).` +
    `\n(no @pings please)`;

  const sent = await thread.send({
    embeds: [new EmbedBuilder().setColor(COLORS.amber).setTitle(FIX_INCOMING_TITLE).setDescription(description).setTimestamp()],
  });
  await StoredReport.syncFromThread(thread);
  await watchCommit(thread.id, {
    msgId: sent.id,
    ticketId: params.ticketId,
    baselineSha: await getLastSeenSha(),
    thresholdDate: new Date().toISOString(),
    submitterId: params.submitterId,
    audience: params.audience,
    staffMessage: params.message,
  });
}

async function completeReadyMessage(thread: ThreadChannel, msgId: string, note: string): Promise<void> {
  const msg = await thread.messages.fetch(msgId).catch(() => null);
  if (!msg) return;
  const embeds = msg.embeds[0]
    ? [EmbedBuilder.from(msg.embeds[0])
        .setColor(COLORS.green)
        .setTitle('✅ User Responded')
        .addFields({ name: '\u200B', value: note })]
    : [];
  await msg.edit({ embeds, components: [] }).catch(err => log.warn({ err }, 'Failed to complete Ready message'));
}

async function ensureTrackerThread(thread: ThreadChannel, guild: import('discord.js').Guild): Promise<{ url: string; threadId: string } | null> {
  const starter = await thread.fetchStarterMessage().catch(() => null);
  const embed = starter?.embeds[0];
  const existing = trackerRefFromStarter(starter);
  if (existing) return existing;

  const tracker = await createRouteTrackerThread(guild, loadConfig(), undefined, thread.url, thread.name);
  if (tracker && starter && embed) {
    const updated = EmbedBuilder.from(embed);
    updated.addFields({ name: '\u200B', value: `${TRACKER_FIELD_PREFIX}(${tracker.url})` });
    await starter.edit({ embeds: [updated] }).catch(err => log.warn({ err }, 'Failed to add tracker field to starter'));
  }
  return tracker;
}

function buildWaitUserModal(ticketId: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`waituser_modal_${ticketId}`)
    .setTitle('Request User Testing');

  const messageInput = new TextInputBuilder({
    custom_id: 'message',
    style: TextInputStyle.Paragraph,
    placeholder: 'What should they test / which logs do you need?',
    required: false,
    max_length: 1024,
  });
  modal.addLabelComponents(new LabelBuilder().setLabel('Message to the user (optional)').setTextInputComponent(messageInput));

  const modeSelect = new StringSelectMenuBuilder()
    .setCustomId('reopen_mode')
    .setMinValues(1)
    .addOptions(
      { label: 'Anytime', value: 'anytime', description: 'The user can respond right away', default: true },
      { label: 'With a new route', value: 'route', description: 'Responding requires submitting a new route' },
      { label: 'From commit newer than now', value: 'newernow', description: 'Wait for the next commit on the watch branch, then ask the user to test' },
      { label: 'Newer than a specific commit', value: 'newer', description: 'New route must be on a chosen commit or newer' },
    );
  modal.addLabelComponents(new LabelBuilder().setLabel('When may the user reopen?').setStringSelectMenuComponent(modeSelect));

  const audienceSelect = new StringSelectMenuBuilder()
    .setCustomId('respond_audience')
    .setMinValues(1)
    .addOptions(
      { label: 'Any Thread Participant', value: 'any', description: 'Anyone in the thread can respond', default: true },
      { label: 'Submitter', value: 'sub', description: 'Only the original submitter can respond' },
    );
  modal.addLabelComponents(new LabelBuilder().setLabel('Who may respond?').setStringSelectMenuComponent(audienceSelect));

  return modal;
}

function buildAssignModal(ticketId: string, defaultUserId: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`assign_modal_${ticketId}`)
    .setTitle('Assign Report');

  const userSelect = new UserSelectMenuBuilder()
    .setCustomId('assignee')
    .setPlaceholder('Select a staff member to assign')
    .setMinValues(1)
    .setMaxValues(1)
    .setDefaultUsers(defaultUserId);
  modal.addLabelComponents(new LabelBuilder().setLabel('Assign this report to').setUserSelectMenuComponent(userSelect));

  return modal;
}

async function assignModalForThread(thread: ThreadChannel, ticketId: string, fallbackUserId: string): Promise<ModalBuilder> {
  const starter = await thread.fetchStarterMessage();
  const current = starter?.embeds[0]?.fields?.find(f => f.name === '👤 Assigned to')?.value.match(/<@(\d+)>/)?.[1];
  return buildAssignModal(ticketId, current ?? fallbackUserId);
}

function buildMergeModal(customId: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(customId)
    .setTitle('Merge Report');

  const targetInput = new TextInputBuilder({
    custom_id: 'target_thread',
    style: TextInputStyle.Short,
    placeholder: 'Paste the target thread URL or ID',
    required: true,
    max_length: 200,
  });
  modal.addLabelComponents(new LabelBuilder().setLabel('Target Thread').setTextInputComponent(targetInput));

  return modal;
}

function buildSnoozeModal(ticketId: string): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`snooze_modal_${ticketId}`)
    .setTitle('Snooze Report');

  const durationSelect = new StringSelectMenuBuilder()
    .setCustomId('duration')
    .setMinValues(1)
    .addOptions(
      { label: '1 day', value: '1d', default: true },
      { label: '3 days', value: '3d' },
      { label: '1 week', value: '1w' },
    );
  modal.addLabelComponents(new LabelBuilder().setLabel('Snooze duration').setStringSelectMenuComponent(durationSelect));

  const reasonInput = new TextInputBuilder({
    custom_id: 'reason',
    style: TextInputStyle.Paragraph,
    placeholder: 'Why is this being snoozed? (optional)',
    required: false,
    max_length: 1024,
  });
  modal.addLabelComponents(new LabelBuilder().setLabel('Reason (optional)').setTextInputComponent(reasonInput));

  return modal;
}

function buildPriorityModal(ticketId: string, current: PriorityLevel | null): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`priority_modal_${ticketId}`)
    .setTitle('Set Priority');

  const select = new StringSelectMenuBuilder()
    .setCustomId('priority')
    .setMinValues(1)
    .addOptions(
      { label: 'No Priority', value: 'none', description: 'Remove the priority icon and tag', ...(current == null ? { default: true } : {}) },
      ...[...PRIORITY_LEVELS].reverse().map(p => ({
        label: `Priority ${p}`,
        value: String(p),
        emoji: PRIORITY_EMOJIS[p],
        description: p === 0 ? 'Highest priority' : p === 5 ? 'Lowest priority' : `Priority ${p}`,
        ...(current === p ? { default: true } : {}),
      })),
    );
  modal.addLabelComponents(new LabelBuilder().setLabel('Priority').setStringSelectMenuComponent(select));

  return modal;
}

function buildRenameModal(thread: ThreadChannel, ticketId: string): ModalBuilder {
  const parts = splitReportTitle(thread.name, ticketId);
  const max = maxRenameLength(parts);

  const modal = new ModalBuilder()
    .setCustomId(`rename_modal_${ticketId}`)
    .setTitle('Rename Thread');

  const titleInput = new TextInputBuilder({
    custom_id: 'title',
    style: TextInputStyle.Short,
    required: true,
    max_length: max,
    value: parts.title.slice(0, max),
  });
  modal.addLabelComponents(
    new LabelBuilder()
      .setLabel('New title')
      .setDescription(`Result: ${parts.prefix}…${parts.suffix}`)
      .setTextInputComponent(titleInput),
  );

  return modal;
}

function quoteTitle(title: string): string {
  return `\`\`\`\n${title}\n\`\`\``;
}

function trackerRefFromStarter(starter: Message | null): { url: string; threadId: string } | null {
  const trackerUrl = starter?.embeds[0]?.fields
    ?.find(f => f.value?.startsWith(TRACKER_FIELD_PREFIX))
    ?.value?.match(/\]\((.+?)\)/)?.[1];
  const trackerThreadId = trackerUrl?.split('/').pop();
  if (!trackerUrl || !trackerThreadId) return null;
  return { url: trackerUrl, threadId: trackerThreadId };
}

async function renameTrackerThread(
  guild: import('discord.js').Guild,
  trackerThreadId: string,
  reportName: string,
): Promise<void> {
  const tracker = await guild.channels.fetch(trackerThreadId).catch(() => null);
  if (!tracker?.isThread()) return;

  const name = stripLeadingEmoji(reportName).trimStart().slice(0, MAX_TITLE_LEN);
  if (tracker.name !== name) {
    await withThreadLock(tracker.id, async () => { await tracker.setName(name); })
      .catch(err => log.warn({ err, trackerThreadId }, 'Failed to rename route tracker thread'));
  }

  const starter = await tracker.fetchStarterMessage().catch(() => null);
  const embed = starter?.embeds[0];
  if (!starter || !embed || embed.title === name) return;
  await starter.edit({ embeds: [EmbedBuilder.from(embed).setTitle(name)] })
    .catch(err => log.warn({ err, trackerThreadId }, 'Failed to retitle route tracker embed'));
}

export type RenameReportOutcome = { noop: true } | { noop: false; name: string };

/** Canonical report rename mutation shared by the Discord modal and Vikunja web edits. */
export async function renameReportThread(
  thread: ThreadChannel,
  guild: import('discord.js').Guild,
  ticketId: string,
  newHumanTitle: string,
): Promise<RenameReportOutcome> {
  const title = newHumanTitle.trim();
  if (!title) throw new Error('Report title cannot be empty');

  // Compute under the existing title lock so status changes cannot be clobbered.
  const outcome = await withThreadLock(thread.id, async () => {
    const desired = await withCurrentBadge(thread, composeReportTitle(splitReportTitle(thread.name, ticketId), title));
    if (thread.name === desired) return { noop: true as const };
    await thread.setName(desired);
    return { noop: false as const, name: desired };
  });
  if (outcome.noop) return outcome;

  await StoredReport.update(thread.id, { threadName: outcome.name });
  const starter = await thread.fetchStarterMessage().catch(() => null);
  const tracker = trackerRefFromStarter(starter);
  if (tracker) await renameTrackerThread(guild, tracker.threadId, outcome.name);
  return outcome;
}

function ticketIdFromStarter(starter: Message | null): string | null {
  if (!starter) return null;
  const staffButton = starter.components
    .filter(row => row.type === ComponentType.ActionRow)
    .flatMap(row => (row as ActionRow<MessageActionRowComponent>).components)
    .find(c => c.type === ComponentType.Button && c.customId?.startsWith('staff_actions_'));
  if (!staffButton || staffButton.type !== ComponentType.Button) return null;
  return staffButton.customId!.replace('staff_actions_', '');
}

interface StaffActionContext {
  thread: ThreadChannel;
  guild: import('discord.js').Guild;
  ticketId: string;
}

// Context menus must stay unacknowledged for showModal. Slash commands defer before fetching the starter.
async function resolveStaffActionContext(interaction: MessageContextMenuCommandInteraction | CommandInteraction): Promise<StaffActionContext | null> {
  const reject = (content: string) => interaction.deferred
    ? interaction.editReply({ content })
    : interaction.reply({ content, flags: MessageFlags.Ephemeral });
  const thread = interaction.channel;
  if (!thread?.isThread()) {
    await reject('This can only be used inside a report thread.');
    return null;
  }

  const guild = interaction.guild;
  if (!guild) {
    await reject('Could not resolve guild.');
    return null;
  }

  const starter = await thread.fetchStarterMessage().catch(() => null);
  const ticketId = ticketIdFromStarter(starter);
  if (!ticketId) {
    await reject('This thread is not a report thread (no Staff Actions button found in its starter message).');
    return null;
  }

  if (await getScheduledClose(thread.id)) {
    await reject('This report is closing soon - staff actions are locked until then.');
    return null;
  }

  const pendingSnooze = await getScheduledSnooze(thread.id);
  if (pendingSnooze) {
    await reject(snoozeLockMsg(pendingSnooze));
    return null;
  }

  return { thread, guild, ticketId };
}

async function beginScheduledClose(thread: ThreadChannel, closedByUserId: string): Promise<{ ok: boolean; message: string }> {
  const closeAt = nextCloseAt();
  const closeStarter = await thread.fetchStarterMessage();
  if (closeStarter) {
    const closeEmbed = closeStarter.embeds[0];
    if (closeEmbed) {
      const closeUpdated = EmbedBuilder.from(closeEmbed);
      closeUpdated.addFields({ name: '​', value: `🔐 Closed by <@${closedByUserId}>` });
      await closeStarter.edit({ embeds: [closeUpdated] }).catch(err => log.warn({ err }, 'Failed to edit starter'));
    }
  }

  const noticeEmbed = new EmbedBuilder()
    .setColor(COLORS.blurple)
    .setTitle('🔐 Closed')
    .setDescription(`Closed by <@${closedByUserId}>.`)
    .addFields(closingNoticeField(closeAt))
    .setTimestamp();
  const noticeMsg = await thread.send({ embeds: [noticeEmbed], components: [cancelCloseRow(thread.id)] }).catch(err => { log.warn({ err }, 'Failed to post closing notice'); return null; });

  const scheduled = await scheduleClose(thread, 'closed', closeAt, noticeMsg?.id ?? '');
  if (!scheduled) {
    await noticeMsg?.delete().catch(() => {});
    return { ok: false, message: 'This report is already closing.' };
  }
  return { ok: true, message: 'Report will close shortly.' };
}

export async function submitAdditionalReport(params: {
  interaction: ModalSubmitInteraction | CommandInteraction | ButtonInteraction;
  thread: ThreadChannel;
  guild: import('discord.js').Guild;
  userId: string;
  routeInput: string;
  details: string;
  ready: { readyMsgId: string } | null;
  force: boolean;
}): Promise<void> {
  const { interaction, thread, guild, userId, routeInput, details, force } = params;
  let { ready } = params;
  log.info({ userId, threadId: thread.id, routeInput, details, ready: !!ready, force }, 'Additional report submitted');
  const reply = (content: string) => interaction.editReply({ content, components: [] });

  const trimmedInput = routeInput.trim();
  let normalizedRoute: string;
  let comps: RouteComponents | undefined;
  try {
    normalizedRoute = normalizeRouteInput(trimmedInput);
    comps = parseRouteComponents(trimmedInput);
  } catch (err) {
    await reply(`Invalid route ID. ${err instanceof Error ? err.message : 'Use the format \`dongle_id/route_name\`, a connect.comma.ai URL, or a stable.konik.ai URL.'}`);
    return;
  }

  const parsed = parseNormalizedRoute(normalizedRoute);
  if (!parsed) {
    await reply('Invalid route ID. Use the format `dongle_id/route_name` (e.g. `a1b2c3d4e5f6a7b8/0000aaaa--98c2d4e6f8`), a connect.comma.ai URL, or a stable.konik.ai URL.');
    return;
  }
  parsed.originalText = trimmedInput;
  parsed.isUrl = /^https?:\/\//i.test(trimmedInput);
  parsed.provider = comps.provider;

  const { dongleId, routeName } = parsed;
  const primary = await validateRoute(dongleId, routeName, comps.startSegment, comps.endSegment, comps.provider);
  if (!primary.valid) {
    await reply('That route does not exist. Please check the Route ID and try again.');
    return;
  }
  parsed.public = primary.public;
  parsed.rlogsAvailable = primary.rlogsAvailable;

  const detailRoutes = details
    ? extractRouteIds(details).filter(r => (r.originalText ?? '').toLowerCase() !== trimmedInput.toLowerCase())
    : [];
  const detailValidations = await Promise.all(detailRoutes.map(r => validateRoute(r.dongleId, r.routeName, undefined, undefined, r.provider)));
  const numberedDetailRoutes = detailRoutes.map((r, i) => ({ ...r, ...detailValidations[i], routeNumber: i + 1 }));

  if (!force) {
    const issues = computeRouteLogIssues([
      { originalText: parsed.originalText, public: primary.public, rlogsAvailable: primary.rlogsAvailable, rlogCheck: primary.rlogCheck },
      ...numberedDetailRoutes.filter(r => r.valid),
    ]);
    if (issues.length > 0) {
      const token = randomUUID();
      await pendingAdditionalReportStore.set(token, { userId, threadId: thread.id, routeInput, details, readyMsgId: ready?.readyMsgId ?? null });
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`archk_${token}`).setLabel('Check Again').setStyle(ButtonStyle.Primary).setEmoji('🔄'),
        new ButtonBuilder().setCustomId(`arfrc_${token}`).setLabel('Share Anyway').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setLabel('Need help?').setStyle(ButtonStyle.Link).setURL(logHelpUrl()),
      );
      await interaction.editReply({ content: issues.join('\n'), components: [row] });
      return;
    }
  }

  if (ready && !await readyPromptAccepts(thread, ready.readyMsgId, userId, interaction.member)) ready = null;

  if (ready) {
    const req = await readyReqStore.get(ready.readyMsgId);
    if (req) {
      const meta = await fetchRouteCommitInfo(dongleId, routeName, parsed.provider);
      if (!meta) {
        await reply("Couldn't read this route's commit (make sure logs are uploaded). Nothing was submitted - the report is still **WAITING FOR USER**; try again once logs are up.");
        return;
      }
      if (isStaleBuild(meta.git_commit_date, req.requiredDate)) {
        const routeShort = meta.git_commit.slice(0, 7);
        const routeWhen = discordTimestamp(meta.git_commit_date);
        const reqWhen = req.requiredDate ? discordTimestamp(req.requiredDate) : null;
        const reqLabel = req.requiredShort ? `required \`${req.requiredShort}\`` : 'the required build';
        await reply(`Route **rejected** - it's from an older build than required: route commit \`${routeShort}\`${routeWhen ? ` (committed ${routeWhen})` : ''} predates ${reqLabel}${reqWhen ? ` (committed ${reqWhen})` : ''}. Nothing was submitted - the report is still **WAITING FOR USER**; test on a newer build and submit a fresh route.`);
        return;
      }
    }
  }

  if (ready && await getScheduledClose(thread.id)) {
    await reply(CLOSING_LOCK_MSG);
    return;
  }

  const tracker = await ensureTrackerThread(thread, guild);
  if (!tracker) {
    await reply('Failed to create a route tracker thread.');
    return;
  }

  const cleanDetails = details ? replaceRouteIds(details, [parsed, ...numberedDetailRoutes], routeNumberLabel) : '';

  const msg = await thread.send({
    content: `<@${userId}>`,
    embeds: [
      new EmbedBuilder()
        .setColor(COLORS.blurple)
        .setDescription(cleanDetails || 'No additional info')
        .addFields({ name: '​', value: `${TRACKER_FIELD_PREFIX}(${tracker.url})` })
        .setTimestamp(),
    ],
  });

  const additionalReportId = String(parseInt(msg.id.slice(-7), 10));
  await msg.edit({
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`split_${additionalReportId}`)
          .setLabel('✂️ Split to Thread')
          .setStyle(ButtonStyle.Secondary),
        staffActionsButton(threadTicketId(thread)),
      ),
    ],
  });
  // The modal supplied this content, but Starbot authored the message. Mirror this
  // one known domain message explicitly instead of broadening the bot-message filter.
  queueVikunjaEmbedComment(thread, msg);

  await addAdditionalRoutesToTracker(
    guild, tracker.threadId, [parsed, ...numberedDetailRoutes.filter(r => r.valid)],
    msg.url, `Additional Report #${additionalReportId}`,
  );

  let lifecycleNote = '';
  if (ready) {
    const forum = await getForum(guild, loadConfig().forumChannelId);
    if (forum) {
      await swapForumTags(thread, forum, { remove: ['WAITING FOR USER'], add: ['WAITING FOR DEV'] })
        .catch(err => log.warn({ err }, 'Failed to swap forum tags for WAITING FOR DEV'));
    }
    await setThreadStatusEmoji(thread, 'waiting-for-dev');
    await StoredReport.syncFromThread(thread);
    await completeReadyMessage(thread, ready.readyMsgId, `A new route was submitted by <@${userId}> - [Additional Report #${additionalReportId}](${msg.url})`);
    await readyReqStore.delete(ready.readyMsgId);
    await notifyAssigneeReady(thread, userId, msg.url);
    lifecycleNote = ' The report is now marked **WAITING FOR DEV**.';
  }

  await StoredReport.update(thread.id, { lastActivityAt: Date.now() });
  await reply(`Route added to the tracker thread.${!primary.public ? ' The route is not yet public - please make it public so staff can view it.' : ''}${lifecycleNote}`);
}

async function rejectIfFrozen(interaction: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction): Promise<boolean> {
  const freeze = await getFreeze();
  if (!freeze) return false;
  if (interaction.member instanceof GuildMember && hasStaffRole(interaction.member)) return false;
  const expiry = freeze.expiresAt ? ` It thaws <t:${Math.floor(freeze.expiresAt / 1000)}:R>.` : '';
  await interaction.reply({ content: `**${freeze.message}**${expiry}`, flags: MessageFlags.Ephemeral });
  return true;
}
@Discord()
export class BotReportActions {
  @ButtonComponent({ id: /^additional_report_/ })
  async additionalReport(interaction: ButtonInteraction) {
    if (await rejectIfFrozen(interaction)) return;
    await interaction.showModal(buildAdditionalReportModal(`additional_report_modal_${interaction.id}`));
  }

  @ButtonComponent({ id: /^archk_/ })
  @ButtonComponent({ id: /^arfrc_/ })
  async additionalReportGate(interaction: ButtonInteraction) {
    const force = interaction.customId.startsWith('arfrc_');
    const token = interaction.customId.split('_')[1];
    const pending = await pendingAdditionalReportStore.get(token);
    if (!pending) {
      await interaction.reply({ content: 'This request has expired. Please submit the additional report again.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== pending.userId) {
      await interaction.reply({ content: 'Only the original submitter can use this.', flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferUpdate();
    const guild = interaction.guild;
    if (!guild) {
      await interaction.editReply({ content: 'Could not resolve guild.', components: [] });
      return;
    }
    let thread: ThreadChannel | null = interaction.channel?.isThread() ? interaction.channel : null;
    if (!thread) {
      const fetched = await guild.channels.fetch(pending.threadId).catch(() => null);
      thread = fetched?.isThread() ? fetched : null;
    }
    if (!thread) {
      await interaction.editReply({ content: 'Could not resolve the report thread.', components: [] });
      return;
    }
    await submitAdditionalReport({
      interaction, thread, guild, userId: pending.userId,
      routeInput: pending.routeInput, details: pending.details,
      ready: pending.readyMsgId ? { readyMsgId: pending.readyMsgId } : null,
      force,
    });
  }

  @ModalComponent({ id: /^waituser_modal_/ })
  async handleWaitUserSubmit(interaction: ModalSubmitInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can request user testing.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: 'Could not resolve guild.', flags: MessageFlags.Ephemeral });
      return;
    }

    const pendingClose = await getScheduledClose(thread.id);
    if (pendingClose) {
      await interaction.reply({ content: CLOSING_LOCK_MSG, flags: MessageFlags.Ephemeral });
      return;
    }

    // Launched from the ephemeral Staff Actions select - acknowledge against that
    // message so the dropdown gets replaced instead of left dangling
    if (interaction.isFromMessage()) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    const ticketId = interaction.customId.replace('waituser_modal_', '');
    const message = interaction.fields.getTextInputValue('message');
    const modeValues = interaction.fields.getStringSelectValues('reopen_mode');
    const mode = modeValues.length > 0 ? modeValues[0] : 'anytime';
    const audienceValues = interaction.fields.getStringSelectValues('respond_audience');
    const audience = audienceValues.length > 0 ? audienceValues[0] : 'any';

    const submitterId = await resolveSubmitterId(thread, guild);

    const forum = await getForum(guild, loadConfig().forumChannelId);
    if (!forum) {
      await interaction.editReply({ content: 'Forum channel not found. Contact an admin.', components: [] });
      return;
    }

    await requestTesting(interaction, thread, forum, { mode, audience, message, submitterId, ticketId });
  }

  @SelectMenuComponent({ id: /^wcommit_/ })
  async handleWaitCommitSelect(interaction: StringSelectMenuInteraction) {
    if (await rejectIfFrozen(interaction)) return;
    const token = interaction.customId.split('_')[1];
    const pending = await waitCommitStore.get(token);
    if (!pending) {
      await interaction.reply({ content: 'This request has expired. Use **Request User Testing** again.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can request user testing.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: 'Could not resolve guild.', flags: MessageFlags.Ephemeral });
      return;
    }

    let thread: ThreadChannel | null = interaction.channel?.isThread() ? interaction.channel : null;
    if (!thread) {
      const fetched = await guild.channels.fetch(pending.threadId).catch(() => null);
      thread = fetched?.isThread() ? fetched : null;
    }
    if (!thread) {
      await interaction.reply({ content: 'Could not resolve the report thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const forum = await getForum(guild, loadConfig().forumChannelId);
    if (!forum) {
      await interaction.reply({ content: 'Forum channel not found. Contact an admin.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferUpdate();

    const requiredSha = interaction.values[0];
    const choice = pending.choices?.find(c => c.sha === requiredSha);
    const requiredShort = choice?.short ?? requiredSha.slice(0, 7);
    const branch = choice?.branch ?? 'unknown';
    const requiredDate = choice?.date;

    await finalizeWaitUser(thread, forum, {
      mode: 'newer',
      audience: pending.audience,
      message: pending.message,
      submitterId: pending.submitterId,
      ticketId: pending.ticketId,
      requiredSha,
      requiredShort,
      branch,
      requiredDate,
    });
    await waitCommitStore.delete(token);

    const committed = requiredDate ? discordTimestamp(requiredDate) : null;
    await interaction.editReply({
      content: `Report marked **WAITING FOR USER** - required commit \`${requiredShort}\` (${branch}${committed ? `, committed ${committed}` : ''}) or newer.`,
      components: [],
    });
  }

  @ButtonComponent({ id: /^ready_/ })
  async handleReadyButton(interaction: ButtonInteraction) {
    const [, mode, audience, ticketId, submitterId] = interaction.customId.split('_');

    if (await rejectIfFrozen(interaction)) return;

    if (interaction.channelId && await getScheduledClose(interaction.channelId)) {
      await interaction.reply({ content: CLOSING_LOCK_MSG, flags: MessageFlags.Ephemeral });
      return;
    }

    const isStaff = interaction.member instanceof GuildMember && hasStaffRole(interaction.member);
    const allowed = isStaff || (audience === 'sub' ? interaction.user.id === submitterId : true);
    if (!allowed) {
      await interaction.reply({ content: 'Only the original submitter (or staff) can respond to this request.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (mode === 'anytime') {
      const modal = new ModalBuilder()
        .setCustomId(`readyfb_modal_${ticketId}_${interaction.message.id}`)
        .setTitle('Ready - Feedback');
      const feedbackInput = new TextInputBuilder({
        custom_id: 'feedback',
        style: TextInputStyle.Paragraph,
        placeholder: 'How did testing go? Anything to add?',
        required: false,
        max_length: 1024,
      });
      modal.addLabelComponents(
        new LabelBuilder().setLabel('Feedback (optional)').setTextInputComponent(feedbackInput),
        new LabelBuilder().setLabel('Route ID (optional)').setTextInputComponent(routeIdInput(false)),
      );
      await interaction.showModal(modal);
      return;
    }

    await interaction.showModal(buildAdditionalReportModal(`additional_report_modal_ready_${ticketId}_${interaction.message.id}`));
  }

  @ModalComponent({ id: /^readyfb_modal_/ })
  async handleReadyFeedbackSubmit(interaction: ModalSubmitInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const msgId = interaction.customId.split('_')[3];

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.editReply({ content: 'This can only be used from a thread.' });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.editReply({ content: 'Could not resolve guild.' });
      return;
    }

    if (await getScheduledClose(thread.id)) {
      await interaction.editReply({ content: CLOSING_LOCK_MSG });
      return;
    }

    const feedback = interaction.fields.getTextInputValue('feedback');
    const routeId = interaction.fields.getTextInputValue('route_id').trim();
    if (routeId) {
      await submitAdditionalReport({
        interaction, thread, guild, userId: interaction.user.id,
        routeInput: routeId, details: feedback,
        ready: { readyMsgId: msgId },
        force: false,
      });
      return;
    }

    log.info({ userId: interaction.user.id, threadId: thread.id, feedback }, 'Report marked ready');
    let feedbackMsg: import('discord.js').Message | null = null;
    if (feedback) {
      const routes = extractRouteIds(feedback);
      const validations = await Promise.all(routes.map(r => validateRoute(r.dongleId, r.routeName, undefined, undefined, r.provider)));
      const numbered = routes.map((r, i) => ({ ...r, ...validations[i], routeNumber: i + 1 }));
      const cleanFeedback = replaceRouteIds(feedback, numbered, routeNumberLabel);
      const validRoutes = numbered.filter(r => r.valid);
      const tracker = validRoutes.length > 0 ? await ensureTrackerThread(thread, guild) : null;

      const feedbackEmbed = new EmbedBuilder()
        .setColor(COLORS.blurple)
        .setTitle('💬 Feedback')
        .setDescription(cleanFeedback || 'No additional info')
        .setTimestamp();
      if (tracker) {
        feedbackEmbed.addFields({ name: '\u200B', value: `${TRACKER_FIELD_PREFIX}(${tracker.url})` });
      }

      feedbackMsg = await thread.send({
        content: `<@${interaction.user.id}>`,
        embeds: [feedbackEmbed],
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(staffActionsButton(threadTicketId(thread)))],
      }).catch(err => { log.warn({ err }, 'Failed to post ready feedback'); return null; });

      if (tracker) {
        await addAdditionalRoutesToTracker(
          guild, tracker.threadId, validRoutes,
          feedbackMsg?.url, feedbackMsg ? 'User Feedback' : undefined,
        );
      }
    }

    const forum = await getForum(guild, loadConfig().forumChannelId);
    if (forum) {
      await swapForumTags(thread, forum, { remove: ['WAITING FOR USER'], add: ['WAITING FOR DEV'] })
        .catch(err => log.warn({ err }, 'Failed to swap forum tags for WAITING FOR DEV'));
    }
    await setThreadStatusEmoji(thread, 'waiting-for-dev');
    await StoredReport.syncFromThread(thread);
    await completeReadyMessage(thread, msgId, feedbackMsg
      ? `Feedback submitted by <@${interaction.user.id}> - [view it](${feedbackMsg.url})`
      : `Marked ready by <@${interaction.user.id}>`);
    await notifyAssigneeReady(thread, interaction.user.id, feedbackMsg?.url);

    await interaction.editReply({ content: 'Thanks! The report is back to **WAITING FOR DEV**.' });
  }

  @ButtonComponent({ id: /^fixed_(?:any|sub)_/ })
  async handleFixedButton(interaction: ButtonInteraction) {
    const [, , ticketId, submitterId] = interaction.customId.split('_');

    if (interaction.channelId && await getScheduledClose(interaction.channelId)) {
      await interaction.reply({ content: CLOSING_LOCK_MSG, flags: MessageFlags.Ephemeral });
      return;
    }

    if (interaction.user.id !== submitterId) {
      const isStaff = interaction.member instanceof GuildMember && hasStaffRole(interaction.member);
      if (isStaff) {
        await interaction.reply({
          content: 'Only the original reporter can mark this as resolved. If closing this was intentional, use **Staff Actions → Close** below.',
          components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
            staffActionsButton(ticketId),
          )],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      await interaction.reply({ content: 'Only the original reporter can mark this as resolved.', flags: MessageFlags.Ephemeral });
      return;
    }

    const threadName = interaction.channel?.isThread() ? interaction.channel.name : '';
    const label = await labelForThread(interaction.channelId, threadName);
    const confirmRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`fixed_confirm_${ticketId}_${submitterId}_${interaction.message.id}`).setLabel(fixedButtonLabel(label)).setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('fixed_confirm_cancel').setLabel('Nevermind').setStyle(ButtonStyle.Secondary),
    );
    await interaction.reply({
      content: `Are you sure you want to mark this as resolved? This will **close this ${reportNoun(label)}** shortly.`,
      components: [confirmRow],
      flags: MessageFlags.Ephemeral,
    });
  }

  @ButtonComponent({ id: /^fixed_confirm_/ })
  async handleFixedConfirm(interaction: ButtonInteraction) {
    const parts = interaction.customId.split('_');
    if (parts[2] === 'cancel') {
      await interaction.update({ content: 'Okay - left open.', components: [] });
      return;
    }
    const [, , ticketId, submitterId, msgId] = parts;

    if (interaction.user.id !== submitterId) {
      await interaction.reply({ content: 'Only the original reporter can mark this as resolved.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (interaction.channelId && await getScheduledClose(interaction.channelId)) {
      await interaction.update({ content: CLOSING_LOCK_MSG, components: [] });
      return;
    }

    const threadName = interaction.channel?.isThread() ? interaction.channel.name : '';
    const label = await labelForThread(interaction.channelId, threadName);
    const modal = new ModalBuilder()
      .setCustomId(`fixed_modal_${ticketId}_${msgId}`)
      .setTitle(fixedModalTitle(label));
    const noteInput = new TextInputBuilder({
      custom_id: 'note',
      style: TextInputStyle.Paragraph,
      placeholder: 'Anything to add for the dev? (optional)',
      required: false,
      max_length: 1024,
    });
    modal.addLabelComponents(new LabelBuilder().setLabel('Additional feedback (optional)').setTextInputComponent(noteInput));
    await interaction.showModal(modal);
  }

  @ModalComponent({ id: /^fixed_modal_/ })
  async handleFixedSubmit(interaction: ModalSubmitInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const msgId = interaction.customId.split('_')[3];

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.editReply({ content: 'This can only be used from a thread.' });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.editReply({ content: 'Could not resolve guild.' });
      return;
    }

    if (await getScheduledClose(thread.id)) {
      await interaction.editReply({ content: CLOSING_LOCK_MSG });
      return;
    }

    const note = interaction.fields.getTextInputValue('note');

    const closeAt = nextCloseAt();
    const resolvedEmbed = new EmbedBuilder()
      .setColor(COLORS.green)
      .setTitle('✅ Resolved by User')
      .setFooter({ text: `Closed by ${interaction.user.tag}` })
      .setTimestamp();
    if (note) resolvedEmbed.setDescription(note);
    resolvedEmbed.addFields(closingNoticeField(closeAt));
    const donateRow = buildDonateRow(loadConfig(), guild.id);
    const noticeMsg = await thread.send({ content: `<@${interaction.user.id}> marked this issue as fixed.`, embeds: [resolvedEmbed], components: [...(donateRow ? [donateRow] : []), cancelCloseRow(thread.id)] }).catch(err => { log.warn({ err }, 'Failed to post resolved embed'); return null; });

    const waitMsg = await thread.messages.fetch(msgId).catch(() => null);
    if (waitMsg) {
      const embeds = waitMsg.embeds[0]
        ? [EmbedBuilder.from(waitMsg.embeds[0])
            .setColor(COLORS.green)
            .setTitle('✅ Resolved by User')
            .addFields({ name: '\u200B', value: `Marked fixed by <@${interaction.user.id}>` })]
        : [];
      await waitMsg.edit({ embeds, components: [] }).catch(err => log.warn({ err }, 'Failed to complete Fixed message'));
    }

    const starter = await thread.fetchStarterMessage().catch(() => null);
    if (starter) {
      const starterEmbed = starter.embeds[0];
      if (starterEmbed) {
        const updated = EmbedBuilder.from(starterEmbed);
        updated.addFields({ name: '\u200B', value: `🔐 Closed by <@${interaction.user.id}> (issue marked fixed)` });
        await starter.edit({ embeds: [updated] }).catch(err => log.warn({ err }, 'Failed to edit starter'));
      }
    }

    const scheduled = await scheduleClose(thread, 'resolved', closeAt, noticeMsg?.id ?? '');
    if (!scheduled) {
      await noticeMsg?.delete().catch(() => {});
      await interaction.editReply({ content: 'This report is already closing.' });
      return;
    }
    await interaction.editReply({ content: 'Thanks! This report will close as resolved shortly - add any final notes before then.' });
  }

  @ButtonComponent({ id: /^cancel_close_/ })
  async cancelClose(interaction: ButtonInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can cancel a scheduled close.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const claimed = await cancelScheduledClose(thread.id);
    if (!claimed) {
      await interaction.reply({ content: 'There is no pending close to cancel.', flags: MessageFlags.Ephemeral });
      return;
    }

    await stripClosingNoticeFrom(thread, claimed.noticeMessageId);
    await thread.send(`↩️ Scheduled close cancelled by <@${interaction.user.id}> - this report stays open.`);
    await interaction.reply({ content: 'Close cancelled - the report stays open.', flags: MessageFlags.Ephemeral });
  }

  @ButtonComponent({ id: /^staff_actions_/ })
  async staffActions(interaction: ButtonInteraction) {
    if (!(interaction.member instanceof GuildMember) || !canRenameThread(interaction.member)) {
      await interaction.reply({ content: 'You do not have permission to use this action.', flags: MessageFlags.Ephemeral });
      return;
    }

    const ticketId = interaction.customId.replace('staff_actions_', '');
    await interaction.reply(buildStaffActionsReply(ticketId, !hasStaffRole(interaction.member)));
  }

  @SelectMenuComponent({ id: /^staff_select_/ })
  async staffSelect(interaction: StringSelectMenuInteraction) {
    if (!(interaction.member instanceof GuildMember) || !canRenameThread(interaction.member)) {
      await interaction.reply({ content: 'You do not have permission to use this action.', flags: MessageFlags.Ephemeral });
      return;
    }

    const [action] = interaction.values;
    if (!['assign', 'close', 'merge', 'waituser', 'waitdev', 'askreport', 'snooze', 'rename', 'priority'].includes(action)) {
      await interaction.reply({ content: 'Invalid action.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (action !== 'rename' && !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'You do not have permission to use this action.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: 'Could not resolve guild.', flags: MessageFlags.Ephemeral });
      return;
    }

    const pendingClose = await getScheduledClose(thread.id);
    if (pendingClose) {
      await interaction.reply({ content: 'This report is closing soon - staff actions are locked until then.', flags: MessageFlags.Ephemeral });
      return;
    }

    const pendingSnooze = await getScheduledSnooze(thread.id);
    if (pendingSnooze) {
      await interaction.reply({ content: snoozeLockMsg(pendingSnooze), flags: MessageFlags.Ephemeral });
      return;
    }

    if (action === 'rename') {
      const ticketId = interaction.customId.replace('staff_select_', '');
      await interaction.showModal(buildRenameModal(thread, ticketId));
      return;
    }

    if (action === 'waitdev') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const forum = await getForum(guild, loadConfig().forumChannelId);
        if (!forum || thread.parentId !== forum.id) {
          await interaction.editReply({ content: 'Use this action in the original driving report.' });
          return;
        }
        const live = await thread.fetch();
        const required = resolveTagIds(forum, ['OPEN', 'WAITING FOR DEV']);
        if (required.length !== 2) {
          await interaction.editReply({ content: 'The driving forum needs both OPEN and WAITING FOR DEV tags.' });
          return;
        }
        const remove = resolveTagIds(forum, ['CLOSED', 'FIXED', 'SNOOZED', 'WAITING FOR USER', IN_PROGRESS_TAG, 'AWAITING DEPLOY']);
        const appliedTags = fitPostTags(forum, [...live.appliedTags.filter(id => !remove.includes(id)), ...required]);
        if (appliedTags.length > 5) {
          await interaction.editReply({ content: 'Remove a non-status tag first to make room for OPEN and WAITING FOR DEV.' });
          return;
        }
        const reopened = await live.edit({ archived: false, locked: false, appliedTags });
        await clearOpenWaitUserPrompts(reopened);
        await setThreadStatusEmoji(reopened, 'waiting-for-dev');
        await StoredReport.syncFromThread(reopened);
        await StoredReport.update(reopened.id, { lastActivityAt: Date.now() });
        queueVikunjaSync(reopened);
        await interaction.editReply({ content: 'Driving report is **OPEN** and **WAITING FOR DEV**. Any linked Companion ticket is unchanged.' });
      } catch (err) {
        log.warn({ err, threadId: thread.id }, 'Failed to restore driving report');
        await interaction.editReply({ content: 'Could not confirm the status change. Check the driving thread and retry.' });
      }
      return;
    }

    if (action === 'askreport') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (thread.archived || thread.locked) {
        await interaction.editReply({ content: 'Reopen this report first, then request an additional report.' });
        return;
      }
      try {
        const forum = await getForum(guild, loadConfig().forumChannelId);
        if (!forum) {
          await interaction.editReply({ content: 'Forum channel not found. Contact an admin.' });
          return;
        }
        const ticketId = interaction.customId.replace('staff_select_', '');
        const submitterId = await resolveSubmitterId(thread, guild);
        await finalizeWaitUser(thread, forum, { mode: 'details', audience: 'any', message: '', submitterId, ticketId });
        await interaction.editReply({ content: 'Report marked **WAITING FOR USER** and the reporter was asked for an additional report.' });
      } catch (err) {
        log.warn({ err, threadId: thread.id }, 'Failed to request additional report');
        await interaction.editReply({ content: 'Could not post the request. Check the thread and retry.' });
      }
      return;
    }

    if (action === 'waituser') {
      const ticketId = interaction.customId.replace('staff_select_', '');
      await interaction.showModal(buildWaitUserModal(ticketId));
      return;
    }

    if (action === 'snooze') {
      const ticketId = interaction.customId.replace('staff_select_', '');
      await interaction.showModal(buildSnoozeModal(ticketId));
      return;
    }

    if (action === 'priority') {
      const ticketId = interaction.customId.replace('staff_select_', '');
      // Tags are the reliable copy (titles are rate-limited); fall back to the title.
      // A failed forum fetch degrades to title-only rather than killing the interaction.
      const forum = await getForum(guild, loadConfig().forumChannelId).catch(() => null);
      const current = forum
        ? priorityFromTags((thread.appliedTags as string[]).map(id => forum.availableTags.find(t => t.id === id)?.name ?? ''))
            ?? priorityFromTitle(thread.name)
        : priorityFromTitle(thread.name);
      await interaction.showModal(buildPriorityModal(ticketId, current));
      return;
    }

    if (action === 'merge') {
      await interaction.showModal(buildMergeModal(`merge_modal_${interaction.id}`));
      return;
    }

    if (action === 'assign') {
      const ticketId = interaction.customId.replace('staff_select_', '');
      await interaction.showModal(await assignModalForThread(thread, ticketId, interaction.user.id));
      return;
    }

    await interaction.deferUpdate();
    await interaction.deleteReply().catch(() => {});

    const closeResult = await beginScheduledClose(thread, interaction.user.id);
    await interaction.followUp({ content: closeResult.message, flags: MessageFlags.Ephemeral });
  }

  @ModalComponent({ id: /^assign_modal_/ })
  async handleAssignSubmit(interaction: ModalSubmitInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can use staff actions.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: 'Could not resolve guild.', flags: MessageFlags.Ephemeral });
      return;
    }

    const pendingClose = await getScheduledClose(thread.id);
    if (pendingClose) {
      await interaction.reply({ content: 'This report is closing soon - staff actions are locked until then.', flags: MessageFlags.Ephemeral });
      return;
    }

    const target = interaction.fields.getSelectedUsers('assignee', false)?.first();
    if (!target) {
      await interaction.reply({ content: 'No user selected.', flags: MessageFlags.Ephemeral });
      return;
    }

    const fromMessage = interaction.isFromMessage();
    if (fromMessage) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
    const respond = (content: string) =>
      fromMessage
        ? interaction.followUp({ content, flags: MessageFlags.Ephemeral })
        : interaction.editReply({ content });

    const member = await guild.members.fetch(target.id).catch(() => null);
    if (!member || !hasStaffRole(member)) {
      await respond(`<@${target.id}> doesn't have the staff role and can't be assigned.`);
      return;
    }

    if (fromMessage) await interaction.deleteReply().catch(() => {});
    const assigned = await setReportAssignee(thread, guild, { userId: target.id, username: target.username }).catch(err => {
      log.warn({ err, threadId: thread.id }, 'Failed to assign report');
      return false;
    });
    await respond(assigned
      ? `Assigned <@${target.id}> to this report.`
      : 'Could not update this report - it may be snoozed or archived. Reopen it and try again.');
  }

  @ModalComponent({ id: /^rename_modal_/ })
  async handleRenameSubmit(interaction: ModalSubmitInteraction) {
    if (!(interaction.member instanceof GuildMember) || !canRenameThread(interaction.member)) {
      await interaction.reply({ content: 'You do not have permission to rename report threads.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: 'Could not resolve guild.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (await getScheduledClose(thread.id)) {
      await interaction.reply({ content: 'This report is closing soon - staff actions are locked until then.', flags: MessageFlags.Ephemeral });
      return;
    }

    const pendingSnooze = await getScheduledSnooze(thread.id);
    if (pendingSnooze) {
      await interaction.reply({ content: snoozeLockMsg(pendingSnooze), flags: MessageFlags.Ephemeral });
      return;
    }

    const newTitle = interaction.fields.getTextInputValue('title').trim();
    if (!newTitle) {
      await interaction.reply({ content: 'The title cannot be empty.', flags: MessageFlags.Ephemeral });
      return;
    }

    const ticketId = interaction.customId.replace('rename_modal_', '');

    const fromMessage = interaction.isFromMessage();
    if (fromMessage) {
      await interaction.deferUpdate();
      await interaction.deleteReply().catch(() => {});
    } else {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
    const respond = (content: string) =>
      fromMessage
        ? interaction.followUp({ content, flags: MessageFlags.Ephemeral })
        : interaction.editReply({ content });

    let outcome: RenameReportOutcome;
    try {
      outcome = await renameReportThread(thread, guild, ticketId, newTitle);
    } catch (err) {
      if (isRateLimit(err)) {
        const retryAt = Math.floor((Date.now() + retryDelay(err)) / 1000);
        await respond(`Discord only allows 2 thread renames per 10 minutes. Try again <t:${retryAt}:R> with:\n${quoteTitle(newTitle)}`);
        return;
      }
      log.warn({ err, threadId: thread.id }, 'Failed to rename report thread');
      await respond(`Failed to rename this thread. Your title was:\n${quoteTitle(newTitle)}`);
      return;
    }

    if (outcome.noop) {
      await respond('The title is already set to that.');
      return;
    }

    log.info({ userId: interaction.user.id, threadId: thread.id, ticketId, name: outcome.name }, 'Report thread renamed');
    await respond(`Renamed to **${outcome.name}**`);
  }

  @ModalComponent({ id: /^priority_modal_/ })
  async handlePrioritySubmit(interaction: ModalSubmitInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can set report priority.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: 'Could not resolve guild.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (await getScheduledClose(thread.id)) {
      await interaction.reply({ content: 'This report is closing soon - staff actions are locked until then.', flags: MessageFlags.Ephemeral });
      return;
    }
    const pendingSnooze = await getScheduledSnooze(thread.id);
    if (pendingSnooze) {
      await interaction.reply({ content: snoozeLockMsg(pendingSnooze), flags: MessageFlags.Ephemeral });
      return;
    }
    if (thread.archived) {
      await interaction.reply({ content: 'This report is closed - priority can only be changed while it is open.', flags: MessageFlags.Ephemeral });
      return;
    }

    const values = interaction.fields.getStringSelectValues('priority');
    if (values.length === 0) {
      await interaction.reply({ content: 'No priority selected.', flags: MessageFlags.Ephemeral });
      return;
    }
    const parsed = values[0] === 'none' ? null : Number(values[0]);
    if (parsed != null && !(PRIORITY_LEVELS as number[]).includes(parsed)) {
      await interaction.reply({ content: 'Invalid priority.', flags: MessageFlags.Ephemeral });
      return;
    }
    const priority = parsed as PriorityLevel | null;
    const ticketId = interaction.customId.replace('priority_modal_', '');

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    // Tags first (no rename sublimit); the title is a projection that may lag.
    let tagOk = true;
    const forum = await getForum(guild, loadConfig().forumChannelId);
    if (forum) {
      const effForum = priority != null ? await ensureForumTag(forum, `Priority ${priority}`) : forum;
      await swapForumTags(thread, effForum, { remove: [...PRIORITY_TAG_NAMES], add: priority != null ? [`Priority ${priority}`] : [] })
        .catch(err => {
          tagOk = false;
          log.warn({ err, threadId: thread.id }, 'Failed to swap priority forum tags');
        });
    } else {
      tagOk = false;
    }

    let outcome: 'renamed' | 'rate-limited' | 'failed' = 'renamed';
    let rateLimitErr: unknown;
    try {
      await withThreadLock(thread.id, async () => {
        const desired = fitTitle(await withCurrentBadge(thread, setPriorityInTitle(thread.name, priority)));
        if (thread.name !== desired) await thread.setName(desired);
      });
    } catch (err) {
      if (isRateLimit(err)) {
        outcome = 'rate-limited';
        rateLimitErr = err;
      } else {
        outcome = 'failed';
        log.warn({ err, threadId: thread.id }, 'Failed to rename report thread for priority');
      }
    }

    await StoredReport.syncFromThread(thread);

    const label = priority == null ? 'No Priority' : `Priority ${priority}`;
    const tagNote = tagOk
      ? `Priority tag set to **${label}**.`
      : `Failed to apply the priority tag - try again.`;
    if (outcome === 'rate-limited') {
      const retryAt = Math.floor((Date.now() + retryDelay(rateLimitErr)) / 1000);
      await interaction.editReply({ content: `${tagNote} The title icon was blocked by Discord's rename limit (2 per 10 min) - run **Set Priority** again <t:${retryAt}:R> to finish it.` });
      return;
    }
    if (outcome === 'failed') {
      await interaction.editReply({ content: `${tagNote} The title could not be updated.` });
      return;
    }
    log.info({ userId: interaction.user.id, threadId: thread.id, ticketId, priority }, 'Report priority set');
    await interaction.editReply({ content: `${tagNote} Title icon updated.` });
  }

  @ButtonComponent({ id: /^split_/ })
  async splitToThread(interaction: ButtonInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can split reports.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guild = interaction.guild;
    if (!guild) return;

    const additionalMsg = interaction.message;
    const additionalEmbed = additionalMsg.embeds?.[0];
    const rawDetails = additionalEmbed?.description?.trim() || '';

    const starter = await thread.fetchStarterMessage();
    if (!starter) {
      await interaction.reply({ content: 'Could not find the report starter message.', flags: MessageFlags.Ephemeral });
      return;
    }

    const opEmbed = starter.embeds[0];
    if (!opEmbed) {
      await interaction.reply({ content: 'Could not find the report embed.', flags: MessageFlags.Ephemeral });
      return;
    }

    const trackerField = opEmbed.fields?.find(f =>
      f.value?.startsWith(TRACKER_FIELD_PREFIX),
    );
    if (!trackerField) {
      await interaction.reply({ content: 'No route tracker thread found for this report.', flags: MessageFlags.Ephemeral });
      return;
    }
    const trackerUrl = trackerField.value?.match(/\]\((.+?)\)/)?.[1];
    if (!trackerUrl) {
      await interaction.reply({ content: 'Could not parse the tracker link.', flags: MessageFlags.Ephemeral });
      return;
    }

    const config = loadConfig();
    const forum = await getForum(guild, config.forumChannelId);
    if (!forum) {
      await interaction.reply({ content: 'Forum channel not found.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferUpdate();

    const opTitle = opEmbed.title || thread.name;
    const splitEmbed = new EmbedBuilder()
      .setColor(COLORS.blurple)
      .setTitle(`${opTitle} (Split)`)
      .setDescription(rawDetails || 'Additional report')
      .addFields(
        { name: '\u200B', value: `${TRACKER_FIELD_PREFIX}(${trackerUrl})` },
        { name: '\u200B', value: `[Original Report \u2192](${starter.url})` },
      )
      .setTimestamp();
    const assigneeId = assigneeIdFromFields(opEmbed.fields);
    if (assigneeId) splitEmbed.addFields(assigneeField(assigneeId));

    const splitName = `✂️ Split - ${splitBadge(thread.name).body}`;
    const threadName = splitName.length > 100 ? splitName.slice(0, 97) + '\u2026' : splitName;

    const newThread = await forum.threads.create({
      name: threadName,
      message: { embeds: [splitEmbed] },
      appliedTags: thread.appliedTags as string[],
    });

    const splitTicketId = String(parseInt(newThread.id.slice(-7), 10));

    // Creation hook: a split is a new report owned by the original submitter.
    const splitSubmitter = await resolveSubmitterId(thread, guild);
    if (splitSubmitter) {
      const splitTagNameById = new Map(forum.availableTags.map(t => [t.id, t.name]));
      await StoredReport.record({
        threadId: newThread.id,
        ticketId: splitTicketId,
        reporterId: splitSubmitter,
        label: 'Split',
        threadName: newThread.name,
        assigneeId,
        url: newThread.url,
        tagNames: (newThread.appliedTags as string[]).map(id => splitTagNameById.get(id) ?? ''),
        createdTimestamp: newThread.createdTimestamp ?? Date.now(),
        lastActivityAt: Date.now(),
      });
    }

    if (assigneeId) {
      await newThread.members.add(assigneeId).catch(err => log.warn({ err }, 'Failed to add assignee to split thread'));
    }

    const splitStarter = await newThread.fetchStarterMessage();
    if (splitStarter) {
      const actionRow = buildActionRow(splitTicketId);
      await splitStarter.edit({ components: [actionRow] }).catch(err => log.warn({ err }, 'Failed to add action buttons'));
      await splitStarter.pin().catch(err => log.warn({ err }, 'Failed to pin split starter'));
    }
    queueVikunjaSync(newThread);
    queueVikunjaRelation(newThread, thread);

    await withThreadLock(`assignee:${thread.id}`, async () => {
      const liveStarter = await thread.fetchStarterMessage({ force: true });
      const liveEmbed = liveStarter?.embeds[0];
      if (!liveStarter || !liveEmbed) return;
      const updatedEmbed = EmbedBuilder.from(liveEmbed);
      const origPostIdx = liveEmbed.fields?.findIndex(
        f => f.name === 'Original Post' || f.value?.startsWith('[Original Post \u2192]'),
      ) ?? -1;
      const splitField = { name: '✂️ Split', value: `[${newThread.name}](${newThread.url})`, inline: true };
      if (origPostIdx >= 0) updatedEmbed.spliceFields(origPostIdx, 0, splitField);
      else updatedEmbed.addFields(splitField);
      await liveStarter.edit({ embeds: [updatedEmbed] });
    }).catch(err => log.warn({ err }, 'Failed to edit OP embed'));

    const updatedAdditionalEmbed = EmbedBuilder.from(additionalEmbed!);
    updatedAdditionalEmbed.addFields({ name: '✂️ Split to', value: `[${newThread.name}](${newThread.url})`, inline: true });
    await interaction.message.edit({
      embeds: [updatedAdditionalEmbed],
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(staffActionsButton(threadTicketId(thread)))],
    }).catch(err => log.warn({ err }, 'Failed to edit additional embed'));
  }

  @ModalComponent({ id: /^additional_report_modal_/ })
  async additionalReportModal(interaction: ModalSubmitInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    // additional_report_modal_ready_<ticketId>_<msgId> reopens a WAITING FOR USER report
    const ready = interaction.customId.startsWith('additional_report_modal_ready_');
    let readyMsgId = ready ? interaction.customId.split('_')[5] : null;

    const routeId = interaction.fields.getTextInputValue('route_id');
    const details = interaction.fields.getTextInputValue('details');

    log.info({
      userId: interaction.user.id,
      type: 'additional',
      route: routeId,
      details: details || null,
    }, 'Additional report submitted');

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.editReply({ content: 'This can only be used from a thread.' });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.editReply({ content: 'Could not resolve guild.' });
      return;
    }

    readyMsgId ??= (await findOpenReadyPrompt(thread))?.id ?? null;

    await submitAdditionalReport({
      interaction, thread, guild, userId: interaction.user.id,
      routeInput: routeId, details,
      ready: readyMsgId ? { readyMsgId } : null,
      force: false,
    });
  }

  @ModalComponent({ id: /^merge_modal_/ })
  async mergeModal(interaction: ModalSubmitInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can merge reports.', flags: MessageFlags.Ephemeral });
      return;
    }

    const targetStr = interaction.fields.getTextInputValue('target_thread').trim();
    const targetId = targetStr.split('/').pop() || targetStr;

    const source = interaction.channel;
    if (!source?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: 'Could not resolve guild.', flags: MessageFlags.Ephemeral });
      return;
    }

    const targetChannel = await guild.channels.fetch(targetId);
    if (!targetChannel?.isThread()) {
      await interaction.reply({ content: 'Target channel is not a valid thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const sourceStarter = await source.fetchStarterMessage();
    if (sourceStarter) {
      const sourceEmbed = sourceStarter.embeds[0];
      if (sourceEmbed) {
        const mergedEmbed = EmbedBuilder.from(sourceEmbed);
        mergedEmbed.addFields({ name: '\u200B', value: `Merged from [${source.name}](${source.url})` });
        await targetChannel.send({ embeds: [mergedEmbed] });
      }
    }

    await interaction.reply({ content: `Report merged into ${targetChannel}.`, flags: MessageFlags.Ephemeral });

    if (guild) {
      queueVikunjaRelation(source, targetChannel);
      const mergeDeferred = await setThreadStatusAndClose(source, 'closed');
      if (mergeDeferred) {
        await interaction.followUp({
          content: 'Closing the source thread - it may take a moment if Discord is rate-limiting us.',
          flags: MessageFlags.Ephemeral,
        }).catch(() => {});
      }
    }
  }

  @ModalComponent({ id: /^snooze_modal_/ })
  async handleSnoozeSubmit(interaction: ModalSubmitInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can snooze reports.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: 'Could not resolve guild.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (await getScheduledClose(thread.id)) {
      await interaction.reply({ content: CLOSING_LOCK_MSG, flags: MessageFlags.Ephemeral });
      return;
    }
    if (await getScheduledSnooze(thread.id)) {
      await interaction.reply({ content: 'This report is already snoozed.', flags: MessageFlags.Ephemeral });
      return;
    }

    const duration = interaction.fields.getStringSelectValues('duration')[0] ?? DEFAULT_SNOOZE;
    const reason = interaction.fields.getTextInputValue('reason').trim();
    const wakeAt = Date.now() + snoozeDurationMs(duration);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    // Capture pre-snooze state so the wake can restore it verbatim. A snoozed
    // ⚪ thread loses its commit watch, so it must wake as WAITING FOR DEV,
    // not as a hollow IN PROGRESS.
    const hadCommitWatch = await hasCommitWatch(thread.id);
    let priorName = thread.name;
    let priorTagIds = thread.appliedTags as string[];
    if (hadCommitWatch) {
      priorName = computeStatusTitle(thread.name, 'waiting-for-dev', String(parseInt(thread.id.slice(-7), 10)));
    }

    // Flag the snoozed state in the forum list via the title emoji.
    await withThreadLock(thread.id, async () => {
      const snoozedName = await withCurrentBadge(
        thread,
        computeStatusTitle(thread.name, 'snoozed', String(parseInt(thread.id.slice(-7), 10))),
      );
      if (thread.name !== snoozedName) await thread.setName(snoozedName);
    }).catch(err => log.warn({ err }, 'Failed to rename thread for snooze'));

    const embed = new EmbedBuilder()
      .setColor(COLORS.amber)
      .setTitle('😴 Snoozed')
      .setDescription(`Snoozed by <@${interaction.user.id}>.${reason ? `\n\n${reason}` : ''}`)
      .addFields(wakesField(wakeAt))
      .setTimestamp();
    const reopenRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId('reopen_now').setLabel('Reopen Now').setStyle(ButtonStyle.Secondary).setEmoji('↩️'),
    );
    const snoozeMsg = await thread.send({ embeds: [embed], components: [reopenRow] }).catch(err => { log.warn({ err }, 'Failed to post snooze notice'); return null; });
    if (!snoozeMsg) {
      await interaction.editReply({ content: 'Failed to post the snooze notice.' });
      return;
    }

    const fetched = await getForum(guild, loadConfig().forumChannelId);
    if (fetched) {
      const forum = await ensureForumTag(fetched, 'SNOOZED');
      if (hadCommitWatch) {
        priorTagIds = priorTagIds.filter(id => forum.availableTags.find(t => t.id === id)?.name !== IN_PROGRESS_TAG);
      }
      await swapForumTags(thread, forum, { remove: ['OPEN', 'WAITING FOR DEV', 'WAITING FOR USER', IN_PROGRESS_TAG], add: ['SNOOZED'] })
        .catch(err => log.warn({ err }, 'Failed to swap forum tags for snooze'));
    }
    // Post the notice before archiving: a locked/archived thread can't receive it.
    if (!thread.locked) await thread.setLocked(true).catch(err => log.warn({ err }, 'Failed to lock snoozed thread'));
    if (!thread.archived) await thread.setArchived(true).catch(err => log.warn({ err }, 'Failed to archive snoozed thread'));

    await scheduleSnooze(thread.id, wakeAt, snoozeMsg.id, reason || undefined, interaction.user.id, priorTagIds, priorName);
    // Snoozing replaces any pending commit watch
    await cancelCommitWatch(thread.id);
    await StoredReport.syncFromThread(thread);
    // The wake timestamp lives in Starbot's scheduler, not the thread update itself.
    queueVikunjaSync(thread);

    await interaction.editReply({ content: `Report snoozed - it will reopen <t:${Math.floor(wakeAt / 1000)}:R>. Use **Reopen Now** on the notice to cancel early.` });
  }

  @ButtonComponent({ id: 'reopen_now' })
  async handleReopenNow(interaction: ButtonInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can reopen a snoozed report.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    if (!(await getScheduledSnooze(thread.id))) {
      await interaction.reply({ content: 'This report is not snoozed.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const entry = await reopenSnoozedThread(thread);
    if (!entry) {
      await interaction.editReply({ content: 'This report is not snoozed.' });
      return;
    }
    await finalizeSnoozeMessage(thread, entry.snoozeMessageId, { title: '↩️ Snooze Cancelled', cancelledBy: interaction.user.id });
    await interaction.editReply({ content: 'Snooze cancelled - report reopened.' });
  }

  @ButtonComponent({ id: /^assign_/ })
  @ButtonComponent({ id: /^close_/ })
  @ButtonComponent({ id: /^merge_/ })
  async legacyButton(interaction: ButtonInteraction) {
    await this.handleLegacyButton(interaction);
  }

  private async handleLegacyButton(interaction: ButtonInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can use staff actions.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This can only be used from a thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const ticketId = await updateThreadButtons(thread);
    if (!ticketId) {
      await interaction.reply({ content: 'Could not update thread buttons. Use `/update-report-thread` instead.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.reply({
      content: `Thread updated to the new button format. (Ticket **${ticketId}**) Use **Staff Actions** to assign, merge, or close.`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

const guildId = loadConfig().guildId;

@Discord()
@Guild(guildId)
@SlashGroup({
  description: 'Report thread management',
  name: 'report-actions',
  defaultMemberPermissions: PermissionFlagsBits.ManageThreads,
})
@SlashGroup('report-actions')
export class ReportCommands {
  @Slash({ description: 'Update the action buttons on this report thread to the latest format', name: 'update-thread' })
  async updateThread(interaction: CommandInteraction) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can update report threads.', flags: MessageFlags.Ephemeral });
      return;
    }

    const channel = interaction.channel;
    if (!channel?.isThread()) {
      await interaction.reply({ content: 'This command can only be used inside a report thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const ticketId = await updateThreadButtons(channel);
    if (!ticketId) {
      await interaction.reply({ content: 'Could not update thread buttons. No report embed found.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.reply({ content: `Report thread buttons updated to the latest format. (Ticket **${ticketId}**)`, flags: MessageFlags.Ephemeral });
  }

  @Slash({ description: 'Open the staff actions menu for this report thread', name: 'staff-actions' })
  async staffActionsCommand(interaction: CommandInteraction) {
    if (!(interaction.member instanceof GuildMember) || !canRenameThread(interaction.member)) {
      await interaction.reply({ content: 'You do not have permission to use this action.', flags: MessageFlags.Ephemeral });
      return;
    }

    const thread = interaction.channel;
    if (!thread?.isThread()) {
      await interaction.reply({ content: 'This command can only be used inside a report thread.', flags: MessageFlags.Ephemeral });
      return;
    }

    const starter = await thread.fetchStarterMessage();
    const ticketId = ticketIdFromStarter(starter);
    if (!ticketId) {
      await interaction.reply({ content: 'No Staff Actions button found in this thread\'s starter message.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.reply(buildStaffActionsReply(ticketId, !hasStaffRole(interaction.member)));
  }

  @Slash({ description: 'Set the emoji shown on reports assigned to you or another staff member', name: 'assignee-emoji' })
  async assigneeEmojiCommand(
    @SlashOption({
      name: 'emoji',
      description: 'One standard emoji, or "none" to remove it',
      required: true,
      type: ApplicationCommandOptionType.String,
    })
    input: string,
    @SlashOption({
      name: 'user',
      description: 'Staff member to change (defaults to you)',
      required: false,
      type: ApplicationCommandOptionType.User,
    })
    user: User | GuildMember | undefined,
    interaction: CommandInteraction,
  ) {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can set assignee emojis.', flags: MessageFlags.Ephemeral });
      return;
    }
    const { guild } = interaction;
    if (!guild) {
      await interaction.reply({ content: 'Could not resolve guild.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const respond = (content: string) => interaction.editReply({ content, allowedMentions: { parse: [] } });
    const targetId = user?.id ?? interaction.user.id;

    let result: string;
    if (input.trim().toLowerCase() === 'none') {
      result = await clearAssigneeEmoji(targetId)
        ? `Removed the assignee emoji for <@${targetId}>.`
        : `<@${targetId}> has no assignee emoji set.`;
    } else {
      const parsed = parseAssigneeEmoji(input);
      if (!parsed.ok) {
        await respond(parsed.reason === 'reserved'
          ? 'That emoji already marks a status, priority or report type - pick another one.'
          : 'Enter exactly one standard emoji, or `none`. Custom server emojis do not work in thread titles.');
        return;
      }
      const target = await guild.members.fetch(targetId).catch(() => null);
      if (!target || !hasStaffRole(target)) {
        await respond(`<@${targetId}> doesn't have the staff role and can't be assigned reports.`);
        return;
      }
      const holder = await claimAssigneeEmoji(targetId, parsed.emoji);
      if (holder) {
        await respond(`${parsed.emoji} is already used by <@${holder}>.`);
        return;
      }
      result = `Assignee emoji for <@${targetId}> set to ${parsed.emoji}.`;
    }

    const threadIds = await reportsNeedingBadgeSync(targetId);
    await scheduleBadgeBackfill(threadIds);
    log.info({ userId: interaction.user.id, targetId, queued: threadIds.length }, 'Assignee emoji changed');
    await respond(`${result} Open assigned reports will update shortly; recently renamed ones can take 10 minutes or so, and inactive posts update once they're unarchived.`);
  }
}

@Discord()
@Guild(guildId)
export class TestingShortcuts {
  @Slash({ name: 'next', description: 'Mark this report as Fix Incoming and request testing after the next commit', defaultMemberPermissions: PermissionFlagsBits.ManageThreads })
  next(interaction: CommandInteraction) {
    return this.request(interaction, 'newernow');
  }

  @Slash({ name: 'logs', description: 'Request a new route to reopen this report', defaultMemberPermissions: PermissionFlagsBits.ManageThreads })
  logs(interaction: CommandInteraction) {
    return this.request(interaction, 'route');
  }

  @Slash({ name: 'ready', description: 'Let the user reopen this report anytime without a new route', defaultMemberPermissions: PermissionFlagsBits.ManageThreads })
  ready(interaction: CommandInteraction) {
    return this.request(interaction, 'anytime');
  }

  @Slash({ name: 'update', description: 'Choose the minimum commit for a new route on this report', defaultMemberPermissions: PermissionFlagsBits.ManageThreads })
  update(interaction: CommandInteraction) {
    return this.request(interaction, 'newer');
  }

  private async request(interaction: CommandInteraction, mode: 'newernow' | 'route' | 'anytime' | 'newer') {
    if (!(interaction.member instanceof GuildMember) || !hasStaffRole(interaction.member)) {
      await interaction.reply({ content: 'Only staff can request user testing.', flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const ctx = await resolveStaffActionContext(interaction);
    if (!ctx) return;
    const { thread, guild, ticketId } = ctx;
    const forum = await getForum(guild, loadConfig().forumChannelId);
    if (!forum || thread.parentId !== forum.id) {
      await interaction.editReply({ content: 'Use this command in a report thread in the reports forum.' });
      return;
    }
    const submitterId = await resolveSubmitterId(thread, guild);
    await requestTesting(interaction, thread, forum, { mode, ticketId, submitterId, audience: 'any', message: '' });
  }
}

@Discord()
export class BotReportStaffContextMenus {
  @ContextMenu({ name: 'Rename Thread', type: ApplicationCommandType.Message, defaultMemberPermissions: 0n })
  @Guild(guildId)
  async renameContext(interaction: MessageContextMenuCommandInteraction) {
    if (!(interaction.member instanceof GuildMember) || !canRenameThread(interaction.member)) {
      await interaction.reply({ content: 'You do not have permission to rename report threads.', flags: MessageFlags.Ephemeral });
      return;
    }
    const ctx = await resolveStaffActionContext(interaction);
    if (!ctx) return;
    await interaction.showModal(buildRenameModal(ctx.thread, ctx.ticketId));
  }

  @ContextMenu({ name: 'Assign', type: ApplicationCommandType.Message, defaultMemberPermissions: PermissionFlagsBits.ManageThreads })
  @Guild(guildId)
  async assignContext(interaction: MessageContextMenuCommandInteraction) {
    const ctx = await resolveStaffActionContext(interaction);
    if (!ctx) return;
    await interaction.showModal(await assignModalForThread(ctx.thread, ctx.ticketId, interaction.user.id));
  }

  @ContextMenu({ name: 'Request User Testing', type: ApplicationCommandType.Message, defaultMemberPermissions: PermissionFlagsBits.ManageThreads })
  @Guild(guildId)
  async waitUserContext(interaction: MessageContextMenuCommandInteraction) {
    const ctx = await resolveStaffActionContext(interaction);
    if (!ctx) return;
    await interaction.showModal(buildWaitUserModal(ctx.ticketId));
  }

  @ContextMenu({ name: 'Merge', type: ApplicationCommandType.Message, defaultMemberPermissions: PermissionFlagsBits.ManageThreads })
  @Guild(guildId)
  async mergeContext(interaction: MessageContextMenuCommandInteraction) {
    const ctx = await resolveStaffActionContext(interaction);
    if (!ctx) return;
    await interaction.showModal(buildMergeModal(`merge_modal_${interaction.id}`));
  }

  @ContextMenu({ name: 'Snooze', type: ApplicationCommandType.Message, defaultMemberPermissions: PermissionFlagsBits.ManageThreads })
  @Guild(guildId)
  async snoozeContext(interaction: MessageContextMenuCommandInteraction) {
    const ctx = await resolveStaffActionContext(interaction);
    if (!ctx) return;
    await interaction.showModal(buildSnoozeModal(ctx.ticketId));
  }

  @ContextMenu({ name: 'Close', type: ApplicationCommandType.Message, defaultMemberPermissions: PermissionFlagsBits.ManageThreads })
  @Guild(guildId)
  async closeContext(interaction: MessageContextMenuCommandInteraction) {
    const ctx = await resolveStaffActionContext(interaction);
    if (!ctx) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await beginScheduledClose(ctx.thread, interaction.user.id);
    await interaction.editReply({ content: result.message });
  }
}

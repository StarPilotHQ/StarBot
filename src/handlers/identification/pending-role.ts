import { Events, type Guild, type GuildMember } from 'discord.js';
import { Discord, On, ArgsOf } from 'discordx';
import { loadConfig } from '../../config.js';
import { createLogger } from '../../logger.js';

const log = createLogger('pending-role');

async function gateIfUnregistered(member: GuildMember): Promise<void> {
  const { guildId, pendingRole, verifiedRole, staffRole } = loadConfig();
  const acceptedRules = !member.pending;
  if (member.guild.id !== guildId || member.user.bot || !acceptedRules) return;
  if (member.roles.cache.hasAny(pendingRole, verifiedRole, staffRole)) return;

  try {
    await member.roles.add(pendingRole, 'Nickname and vehicle not set yet');
  } catch (err) {
    log.error({ err, memberId: member.id }, 'Failed to assign pending role');
  }
}

export async function gateMissedMembers(guild: Guild): Promise<void> {
  try {
    const members = await guild.members.fetch();
    for (const member of members.values()) await gateIfUnregistered(member);
  } catch (err) {
    log.error({ err }, 'Failed to check members for the pending role');
  }
}

@Discord()
export class PendingRole {
  @On({ event: Events.GuildMemberAdd })
  async memberAdd([member]: ArgsOf<Events.GuildMemberAdd>): Promise<void> {
    await gateIfUnregistered(member);
  }

  @On({ event: Events.GuildMemberUpdate })
  async memberUpdate([, member]: ArgsOf<Events.GuildMemberUpdate>): Promise<void> {
    await gateIfUnregistered(member);
  }
}

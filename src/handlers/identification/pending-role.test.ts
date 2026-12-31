import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', () => ({
  loadConfig: () => ({ guildId: 'guild', pendingRole: 'pending', verifiedRole: 'verified', staffRole: 'staff' }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }),
}));

import type { Guild, GuildMember } from 'discord.js';
import { PendingRole, gateMissedMembers } from './pending-role.js';

const add = vi.fn();

function member({ id = 'member', guild = 'guild', bot = false, pending = false, roles = [] as string[] } = {}): GuildMember {
  return {
    id, pending, guild: { id: guild }, user: { bot },
    roles: { cache: { hasAny: (...ids: string[]) => ids.some(role => roles.includes(role)) }, add: (role: string) => add(id, role) },
  } as unknown as GuildMember;
}

beforeEach(() => {
  add.mockReset().mockResolvedValue(undefined);
});

describe('PendingRole', () => {
  it('waits for the rules to be accepted before gating a new member', async () => {
    const handler = new PendingRole();
    const joined = member({ pending: true });
    await handler.memberAdd([joined]);
    expect(add).not.toHaveBeenCalled();

    await handler.memberUpdate([joined, member({ roles: ['egpu'] })]);
    expect(add).toHaveBeenCalledExactlyOnceWith('member', 'pending');
  });

  it.each([
    ['already gated', { roles: ['pending'] }],
    ['registered', { roles: ['verified'] }],
    ['staff', { roles: ['staff'] }],
    ['a bot', { bot: true }],
    ['in another server', { guild: 'elsewhere' }],
  ])('leaves a member alone when they are %s', async (_, options) => {
    await new PendingRole().memberUpdate([member(), member(options)]);
    expect(add).not.toHaveBeenCalled();
  });
});

describe('gateMissedMembers', () => {
  it('gates everyone who was missed, even when one fails', async () => {
    add.mockRejectedValueOnce(new Error('Missing Permissions'));
    const members = [member({ id: 'left' }), member({ id: 'registered', roles: ['verified'] }), member({ id: 'missed' })];
    const guild = { members: { fetch: async () => new Map(members.map(m => [m.id, m])) } } as unknown as Guild;
    await gateMissedMembers(guild);
    expect(add.mock.calls).toEqual([['left', 'pending'], ['missed', 'pending']]);
  });
});
